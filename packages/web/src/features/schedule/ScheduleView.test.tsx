import { deleteTrailHandle, useDeleteSession } from '@/features/taskDelete/deleteSession';
import { makeReceipt } from '@/features/taskDelete/testReceipt';
import type { DeleteHandlers } from '@/features/taskDelete/useTaskDelete';
import { useEffect, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { formatChord } from '@/lib/platform';
import { render, screen, cleanup, waitFor, act, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { pressOffline } from '@/test/pressOffline';
import { MemoryRouter, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FIXTURE_TASKS, FIXTURE_LINKS } from '@/fixtures/tasks';
import { setFeatureFlag } from '@/lib/featureFlags';
import type { MatchParams } from '@/test/fakeTaskMatch';
import type { Task, TaskLink } from '@/types';
import { ROLE_VIEWER, ROLE_MEMBER, ROLE_SCHEDULER, ROLE_ADMIN } from '@/lib/roles';
import { useRecurringRowsStore } from './recurringRowsStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useTrailStore, newestUndoableEntry } from './trail/trailStore';
import { READ_ONLY_REFUSAL } from './trail/structuralActs';
import { AUTHOR_PARENT_PARAM } from './authorParam';
import { TaskGroupingRefused } from '@/hooks/useTaskGrouping';
import { useWbsStore } from '@/stores/wbsStore';
import { useDragStore } from '@/stores/dragStore';
import { pinShellV1 } from '@/test/pinShellV1';

// ---------------------------------------------------------------------------
// matchMedia stub (jsdom lacks it). `mockMobile` flips the max-width branch that
// drives ScheduleView's `isMobile` (mobile MobileSchedule surface, #1671).
// ---------------------------------------------------------------------------
let mockMobile = false;
const makeMq = (query: string) => {
  const isMinWidth = /^\(min-width:/.test(query);
  // prefers-reduced-motion and max-width:767 both resolve via `mockMobile`
  // (max-width matches when mobile); min-width matches when NOT mobile.
  const matches = isMinWidth ? !mockMobile : mockMobile;
  return {
    matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  } as unknown as MediaQueryList;
};
vi.stubGlobal('matchMedia', vi.fn().mockImplementation(makeMq));

// ---------------------------------------------------------------------------
// Mutable mock state — each test picks the tasks / role / surfaces it needs.
// ---------------------------------------------------------------------------
let mockTasks: Task[] | null = FIXTURE_TASKS;
let mockLinks: TaskLink[] = FIXTURE_LINKS;
let mockIsLoading = false;
let mockIsSlim = false;
let mockLinksStatus: 'loading' | 'error' | undefined;
const retryLinksMock = vi.fn();
let mockError: Error | null = null;
let mockRole: number | null = ROLE_MEMBER;
let mockRoleError = false;
/**
 * `can_author` as the SERVER would compute it (#3034, ADR-0773 §2).
 *
 * `ScheduleView`'s authoring gate reads `Project.can_author`, not the role
 * ordinal, so this mock stands in for `role_can_author_plan` rather than for a
 * second client-side rule — which is why it reproduces the band exclusion
 * (`>= MEMBER` *minus* the 200–299 resource-management band) instead of a plain
 * threshold. Deriving it from `mockRole` keeps every existing role-driven test
 * in this file honest; the Scheduler cases below are the ones that would pass
 * under a plain `>=` and must not.
 *
 * Set `mockCanAuthorOverride` to model a state the role cannot express:
 * `'unresolved'` is the project detail not having landed yet, which is a
 * different thing from the server answering "no".
 */
let mockCanAuthorOverride: boolean | 'unresolved' | undefined;
function serverCanAuthor(): boolean | undefined {
  if (mockCanAuthorOverride === 'unresolved') return undefined;
  if (mockCanAuthorOverride !== undefined) return mockCanAuthorOverride;
  if (mockRole == null) return false;
  if (mockRole >= ROLE_SCHEDULER && mockRole < ROLE_ADMIN) return false;
  return mockRole >= ROLE_MEMBER;
}
let mockSurfaces = { monte_carlo: true, baselines: true };
// #3312: the seeding state reads the polled template application. `result_summary`
// is required even while pending — `SeedBanner` dereferences it unguarded once the
// status reaches `success`, and crashes the whole render without it.
let mockArchived = false;
let mockApplicationStatus: string | undefined = 'success';
let mockApplicationUnreadable = false;
let mockProjectId = 'project-1';
import { TASKS_LOADING_REFUSAL, linksRefusal } from './linksState';
vi.mock('@/hooks/useProjectTemplates', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useUndoTemplateApplication: () => ({ mutate: undoTemplateApplyMock, isPending: false }),
  useTemplateApplication: (applicationId: string | null) => ({
    data:
      applicationId && !mockApplicationUnreadable && mockApplicationStatus !== undefined
        ? {
            id: applicationId,
            template: 'tpl-1',
            template_name: 'Delivery skeleton',
            error_detail: 'Template structure is no longer valid.',
            status: mockApplicationStatus,
            result_summary: { tasks_created: 0, milestones_created: 0, dependencies_created: 0 },
            undone_at: null,
          }
        : undefined,
    isPending:
      applicationId !== null && !mockApplicationUnreadable && mockApplicationStatus === undefined,
  }),
}));
let mockBreakpoint: 'sm' | 'md' | 'lg' = 'lg';
let mockIsExporting = false;
let mockExportError: string | null = null;
// Server-resolved methodology (#2619) — drives the explanatory empty state.
// `undefined` lets ScheduleView's own `?? 'HYBRID'` fallback apply, matching
// every pre-#2619 test's implicit expectation.
let mockEffectiveMethodology: string | undefined;

const exportProjectMock = vi.fn();
let createTaskCounter = 0;
// Set to make the next create REFUSE instead of succeeding. Without it the
// `onError` arm is unreachable and, worse, the property #3018 turns on —
// announce and record on SUCCESS, never on the keystroke — is untestable: a mock
// that only ever succeeds cannot tell a create-time recordAct from a
// success-time one.
let nextCreateTaskFails = false;
const createTaskMutate = vi.fn(
  (
    vars: Record<string, unknown>,
    opts?: { onSuccess?: (created: { id: string }) => void; onError?: (e: unknown) => void },
  ) => {
    if (nextCreateTaskFails) {
      opts?.onError?.(new Error('create refused'));
      return;
    }
    opts?.onSuccess?.({ id: 'new-task-1', ...(vars as object) });
  },
);
// duplicateSubtree (#2727, ADR-0776 §2) awaits mutateAsync sequentially to
// remap each clone's parent_id — the sync-only `mutate` mock above can't
// drive that. Each call gets a distinct id so a subtree walk's `idMap`
// resolves correctly.
const createTaskMutateAsync = vi.fn((vars: Record<string, unknown>) => {
  createTaskCounter += 1;
  return Promise.resolve({ id: `dup-task-${createTaskCounter}`, ...(vars as object) });
});
const deleteTaskMutate = vi.fn();
const updateTaskMutate = vi.fn();
let mockSprints: { id: string; name: string; state: string }[] = [];
const updateTaskMutateAsync = vi.fn((_vars: Record<string, unknown>) => Promise.resolve({}));
const reorderTaskMutate = vi.fn();
// Group / Ungroup (#2955). Each drives its `onSuccess` synchronously with a fixture
// response so the outcome copy, the trail entry and the ledger binding are all
// observable without a server.
// Set to make the next group/ungroup REFUSE instead of succeeding. Without this the
// six `onError` arms in ScheduleView are unreachable — a mock that only ever calls
// `onSuccess` makes an error branch look covered because the file around it is.
// The #2951 gesture's batch. Like `groupTasksMutate`, it can be made to REFUSE and to
// return an EMPTY 207 — the batch endpoint answers 207 with per-row rejections, so
// "request succeeded, nothing applied" is a real outcome the handler has to treat as a
// failure. A mock that only ever applies makes that arm look covered.
let nextBulkCreateError: unknown = null;
let nextBulkCreateApplies = true;
const bulkCreateMutate = vi.fn(
  (
    _ops: unknown[],
    opts?: {
      onSuccess?: (d: {
        applied: { id: string }[];
        rejected: unknown[];
        skipped: unknown[];
        operation_id: string | null;
      }) => void;
      onError?: (e: unknown) => void;
    },
  ) => {
    if (nextBulkCreateError !== null) {
      opts?.onError?.(nextBulkCreateError);
      return;
    }
    opts?.onSuccess?.({
      applied: nextBulkCreateApplies ? [{ id: 'child-1' }] : [],
      rejected: [],
      skipped: [],
      operation_id: nextBulkCreateApplies ? 'op-bulk-1' : null,
    });
  },
);

let nextGroupingError: unknown = null;
const groupTasksMutate = vi.fn(
  (
    vars: { taskIds: string[]; name?: string | null },
    opts?: {
      onSuccess?: (data: Record<string, unknown>) => void;
      onError?: (error: unknown) => void;
    },
  ) => {
    if (nextGroupingError !== null) {
      opts?.onError?.(nextGroupingError);
      return;
    }
    opts?.onSuccess?.({
      container: {
        id: 'container-1',
        name: vars.name ?? 'New phase',
        wbs_path: '1',
        structure_role: 'container',
        parent_id: null,
      },
      grouped_ids: vars.taskIds,
      left_alone: [],
      updated: [],
      warning: null,
      operation_id: 'group-op-1',
    });
  },
);
const ungroupTasksMutate = vi.fn(
  (
    taskId: string,
    opts?: {
      onSuccess?: (data: Record<string, unknown>) => void;
      onError?: (error: unknown) => void;
    },
  ) => {
    if (nextGroupingError !== null) {
      opts?.onError?.(nextGroupingError);
      return;
    }
    opts?.onSuccess?.({
      container_id: taskId,
      lifted_ids: ['t4', 't5'],
      removed_dependency_ids: [],
      updated: [],
      warning: null,
      operation_id: 'ungroup-op-1',
    });
  },
);
const createBaselineMutate = vi.fn();
// Drag-to-link create (#1666). Capturable so create-link tests can assert the
// FS/0-lag payload and drive the onSuccess / onError branches.
const addDepMutate = vi.fn();

// Toast is fired by the create-link offline/cyclic branches and baseline
// capture — mock it so those code paths are observable without a ToastHost.
const toastInfo = vi.fn<(m: string) => void>();
const toastError = vi.fn<(m: string) => void>();
const toastSuccess = vi.fn<(m: string) => void>();
vi.mock('@/components/Toast', () => ({
  toast: {
    info: (m: string) => toastInfo(m),
    error: (m: string) => toastError(m),
    success: (m: string) => toastSuccess(m),
  },
}));

// Fake canvas engine handed to onEngineReady by the CanvasScheduleTimeline stub.
const fakeEngine = {
  selectedTaskIds: new Set<string>(),
  setOutlineSelection: vi.fn(),
  setBaselineMoves: vi.fn(),
  setLinkStubs: vi.fn(),
  on: vi.fn(() => vi.fn()),
  setHoverChain: vi.fn(),
  setFilterHighlight: vi.fn(),
  selectTask: vi.fn(),
  scrollToDate: vi.fn(),
  fitToProject: vi.fn(),
  updateTask: vi.fn(),
  // #2997: the view tells the engine when the pointer class moves the row
  // pitch, so the hit index and the paint are re-derived off the new height.
  rowMetricsChanged: vi.fn(),
  // #3053: the view tells the engine whether the reader may author dependency
  // edges, so a refused reader never gets the handle, the crosshair, or the arm.
  setLinkAuthoring: vi.fn(),
  setBarEditing: vi.fn(),
  scales: null,
  scrollLeft: 0,
};

// keyBindings captured from useScheduleKeyboard so tests can invoke the
// registered shortcut handlers directly (escape / mod+= / mod+m / mod+p …).
let capturedKeyBindings: Record<string, (e: KeyboardEvent) => void> = {};

// ---------------------------------------------------------------------------
// Data-hook mocks
// ---------------------------------------------------------------------------
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => mockProjectId }));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({
    tasks: mockTasks,
    links: mockLinks,
    externalLinks: mockExternalLinks,
    isLoading: mockIsLoading,
    error: mockError,
    isSlim: mockIsSlim,
    linksStatus: mockLinksStatus,
    retryLinks: retryLinksMock,
  }),
}));
let matchPending = false;
let matchAsked: string[] = [];
vi.mock('@/components/filters/shared/useTaskMatch', async () => {
  const { fakeTaskMatch } = await import('@/test/fakeTaskMatch');
  return {
    useTaskMatch: (projectId: string | null, params: MatchParams) => {
      if (projectId === null) {
        return { status: 'idle', ids: null, retry: () => undefined };
      }
      matchAsked.push(projectId);
      if (matchPending) return { status: 'first-load', ids: null, retry: () => undefined };
      return fakeTaskMatch(mockTasks ?? [], params);
    },
  };
});
vi.mock('@/hooks/useMonteCarloResult', () => ({
  useMonteCarloResult: () => ({ data: undefined }),
}));
vi.mock('@/hooks/useSprints', () => ({
  useSprints: () => ({ sprints: mockSprints, isLoading: false }),
  useLiveSprints: () => [],
}));
vi.mock('@/hooks/useShellStats', () => ({
  useShellStats: () => ({ data: { healthBand: 'on_track', healthBandSource: 'computed' } }),
}));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({
    data: {
      id: 'project-1',
      name: 'Test Project',
      code: 'TP',
      program: null,
      start_date: '2026-10-01',
      start_floor: '2026-10-01',
      lifecycle: mockLifecycle,
      is_sample: false,
      recalculated_at: '2026-10-01T00:00:00Z',
      effective_methodology: mockEffectiveMethodology,
      can_author: serverCanAuthor(),
      // #3357. This literal is untyped, so `tsc` cannot see the field become
      // required on `ApiProjectDetail` — omitting it would silently render every
      // ScheduleView test with `classifyCanUndo={undefined}`, which is exactly the
      // value that makes the disclosure absent and every absence assertion vacuous.
      can_undo_batch_operations: true,
      is_archived: mockArchived,
    },
    isLoading: false,
  }),
}));
// The methodology action is withheld from a non-admin; the specs asserting it run as one.
vi.mock('@/hooks/useAdminSettingsAccess', () => ({
  useAdminSettingsAccess: () => ({ verdict: 'admin', refetch: () => {} }),
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: { id: 'test-user-1', display_name: 'Test User' },
    isLoading: false,
  }),
}));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: mockRole, isLoading: false, isError: mockRoleError }),
}));
vi.mock('@/hooks/useSurfaceVisibility', () => ({
  useSurfaceVisibility: () => mockSurfaces,
}));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => mockBreakpoint,
}));
// `undefined` models an unsettled read — the Read → Author gate must ask then (#3748).
let mockBaselines: Array<{ id: string; name: string; is_active: boolean }> | undefined = [];
let mockBaselineDatesLoaded = true;
let mockDrawn: Record<string, unknown> = {};
vi.mock('@/hooks/useBaselines', () => ({
  useCreateBaseline: () => ({ mutate: createBaselineMutate, isPending: false }),
  // ScheduleView reads the baseline list to pass activeBaselineName into the
  // capture confirm dialog (#2215), and to gate Read → Author (#3748). Default
  // to no baselines.
  useBaselines: () => ({ data: mockBaselines, isLoading: false, isError: false }),
  // Ghost-bar gating (#3821): the menu item follows there being a baseline to
  // draw, the canvas/legend follow a LOADED date map. `mockBaselineDatesLoaded`
  // models the detail read still being in flight; `mockDrawn` overrides the
  // resolver for the non-active and unknown-id cases (#5609).
  DRAWN_BASELINE_PARAM: 'baseline',
  useDrawnBaseline: () => {
    const active = mockBaselines?.find((b) => b.is_active) ?? null;
    return {
      baseline: active,
      activeBaseline: active,
      isNonActive: false,
      dates: active && mockBaselineDatesLoaded ? new Map() : null,
      isLoading: false,
      isError: false,
      retry: vi.fn(),
      unknownId: null,
      ...mockDrawn,
    };
  },
}));
vi.mock('@/hooks/useMsProjectImportExport', () => ({
  useExportMsProject: () => ({
    exportProject: exportProjectMock,
    isExporting: mockIsExporting,
    error: mockExportError,
  }),
}));
vi.mock('@/hooks/useGlobalShortcut', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  claimHelpShortcut: () => vi.fn(),
}));
// Read by the useProject / useScheduleTasks mocks above; only the preview specs set them.
let mockLifecycle: 'draft' | 'active' | undefined;
const mockExternalLinks: TaskLink[] = [];
const useDragCpmMock = vi.fn<(options: { externalLinks?: TaskLink[] }) => void>();
const useKeyboardRescheduleMock =
  vi.fn<
    (options: { externalLinks?: TaskLink[]; onOpenDatePopover: (taskId: string) => void }) => void
  >();
const commitRescheduleMock = vi.fn<(taskId: string, newStart: string) => void>();
vi.mock('@/hooks/useDragCpm', () => ({
  useDragCpm: (options: { externalLinks?: TaskLink[] }) => useDragCpmMock(options),
}));
vi.mock('@/hooks/useKeyboardReschedule', () => ({
  useKeyboardReschedule: (options: Parameters<typeof useKeyboardRescheduleMock>[0]) => {
    useKeyboardRescheduleMock(options);
    return { commitReschedule: commitRescheduleMock };
  },
}));
vi.mock('@/hooks/useTaskMutations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useTaskMutations')>();
  return {
    ...actual,
    useIndentTask: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
    useOutdentTask: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
    useUpdateTask: () => ({
      mutate: updateTaskMutate,
      mutateAsync: updateTaskMutateAsync,
      isPending: false,
      variables: undefined,
    }),
    useCreateTask: () => ({
      mutate: createTaskMutate,
      mutateAsync: createTaskMutateAsync,
      isPending: false,
      variables: undefined,
    }),
    useBulkCreateTasks: () => ({ mutate: bulkCreateMutate, isPending: false }),
    useReorderTasks: () => ({ mutate: reorderTaskMutate, isPending: false, variables: undefined }),
    useAddDependency: () => ({ mutate: addDepMutate, isPending: false, variables: undefined }),
    parseCyclicDependencyError: (err: unknown) =>
      (err as { cyclic?: boolean } | null)?.cyclic ? { path: ['a', 'b'] } : null,
  };
});

vi.mock('@/hooks/useTaskGrouping', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useTaskGrouping')>();
  return {
    ...actual,
    useGroupTasks: () => ({ mutate: groupTasksMutate, isPending: false }),
    useUngroupTasks: () => ({ mutate: ungroupTasksMutate, isPending: false }),
  };
});

// Captures the real, fully-wired BuildModeApi that ScheduleView hands to
// <BuildModeProvider> — same capture-into-module-var pattern as
// capturedKeyBindings below. TaskListPanel is stubbed out (it has its own
// tests), so this is the only way to exercise duplicateSubtree's actual
// orchestration (#2727, ADR-0776 §2: subtree walk, id remapping, top-level-
// selected-node filtering) rather than just asserting a row delegates to it.
let capturedBuildMode: import('./buildMode').BuildModeApi | null = null;
// Counts row-list derivations so a test can prove a selection change does not
// rebuild the tree in v1 (the cap-exemption ids are v2-only memo inputs).
const flattenVisibleSpy = vi.hoisted(() => vi.fn());
vi.mock('@/features/grid/buildWbsTree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/grid/buildWbsTree')>();
  return {
    ...actual,
    flattenVisible: (...args: Parameters<typeof actual.flattenVisible>) => {
      flattenVisibleSpy();
      return actual.flattenVisible(...args);
    },
  };
});
// `null` = the real hook; the ⌘Z arbitration specs hand the view a receipt.
let mockPasteMany: Record<string, unknown> | null = null;
const undoTemplateApplyMock = vi.hoisted(() => vi.fn());
const undoStructuralMock = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useStructuralUndo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useStructuralUndo')>()),
  useUndoStructuralOperation: () => ({ mutate: undoStructuralMock, isPending: false }),
}));
vi.mock('./buildMode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./buildMode')>();
  return {
    ...actual,
    usePasteMany: (...args: Parameters<typeof actual.usePasteMany>) => {
      const real = actual.usePasteMany(...args);
      return mockPasteMany ? { ...real, ...mockPasteMany } : real;
    },
    BuildModeProvider: ({
      api,
      children,
    }: {
      api: import('./buildMode').BuildModeApi;
      children: ReactNode;
    }) => {
      capturedBuildMode = api;
      return <actual.BuildModeProvider api={api}>{children}</actual.BuildModeProvider>;
    },
  };
});

// Schedule-local hooks
vi.mock('./useScheduleKeyboard', () => ({
  useScheduleKeyboard: (b: Record<string, (e: KeyboardEvent) => void>) => {
    capturedKeyBindings = b;
  },
}));
vi.mock('./useDependencyHover', () => ({
  useDependencyHover: (originId: string | null) => {
    hoverOriginMock(originId);
    return {
      hoveredId: null,
      chain: new Set<string>(),
      predecessors: new Set<string>(),
      successors: new Set<string>(),
    };
  },
}));
vi.mock('./useScheduleCommit', () => ({
  useScheduleCommit: () => ({
    commitKeyboardReschedule: vi.fn(),
    state: null,
    beforeStartPrompt: null,
    isPending: false,
    beforeStartPending: false,
    handleConfirm: vi.fn(),
    handleCancel: vi.fn(),
    handleDismissByOutsideClick: vi.fn(),
    handleSnapToProjectStart: vi.fn(),
    handleMoveProjectStart: vi.fn(),
    handleCancelBeforeStart: vi.fn(),
  }),
}));
vi.mock('./export/useScheduleExport', () => ({
  useScheduleExport: (args: typeof exportArgs) => ({
    openDialog: vi.fn(),
    canExport: !(exportArgs = args).blocked,
    blocked: args.blocked ?? null,
    open: false,
    phase: 'idle',
    options: {
      paper: 'a4',
      includeArrows: true,
      includeOwnerColumn: true,
      includeCpSummary: true,
    },
    setOption: vi.fn(),
    filteredCount: 0,
    estimateMs: 0,
    progress: 0,
    result: null,
    error: null,
    visibleWindowAvailable: false,
    startExport: vi.fn(),
    cancel: vi.fn(),
    reset: vi.fn(),
    openInViewer: vi.fn(),
    closeDialog: vi.fn(),
    printSurfaceMounted: false,
    printRef: { current: null },
    printData: null,
    printDataDate: null,
  }),
}));

// ---------------------------------------------------------------------------
// Child-component stubs — the heavy canvas / drawer / modal children are
// covered by their own tests. Stubbing them keeps this suite focused on
// ScheduleView's own orchestration while still executing all of its JSX.
// ---------------------------------------------------------------------------
vi.mock('./CanvasScheduleTimeline', () => ({
  CanvasScheduleTimeline: ({
    tasks,
    links,
    onEngineReady,
    chartOptions,
    canEditRow,
    rowFilter,
  }: {
    rowFilter?: import('./scheduleRowFilter').ScheduleFilterClassification;
    tasks: Task[];
    links: TaskLink[];
    onEngineReady?: (e: unknown) => void;
    chartOptions?: { showBaselineBars?: boolean };
    canEditRow?: (task: Task) => boolean;
  }) => {
    useEffect(() => {
      onEngineReady?.(fakeEngine);
    }, [onEngineReady]);
    return (
      <div
        data-testid="canvas-timeline"
        data-dimmed={tasks
          .filter((t) => rowFilter?.stateById.get(t.id) === 'dim')
          .map((t) => t.id)
          .join(',')}
        data-baseline-bars={chartOptions?.showBaselineBars === true ? 'on' : 'off'}
        // The per-row authoring verdict the real timeline hands its context menu
        // and the outline's row menus (#3382): surfaced so the slim gate is observable.
        data-editable-rows={tasks
          .filter((t) => canEditRow?.(t) === true)
          .map((t) => t.id)
          .join(',')}
      >
        canvas:{tasks.length}:{links.length}
      </div>
    );
  },
}));
/** The rows of every list render, for what must hold in the render that opens a phase. */
const panelRenders = vi.hoisted((): string[][] => []);
/** The last props ScheduleView handed the list, for gates the stub does not draw (#3382). */
let panelProps: {
  focusChainIds?: Set<string>;
  onHoverChange?: (id: string | null) => void;
  onAddDependencyRequest?: (id: string) => void;
  onClassifyRequest?: (id: string) => void;
} = {};
const hoverOriginMock = vi.fn<(id: string | null) => void>();
let exportArgs: { blocked?: { reason: string; short: string } | null } = {};
vi.mock('./TaskListPanel', () => ({
  // The real draft row lives in TaskListPanel (and has its own spec); this stub
  // surfaces `onCommitDraftRow` so ScheduleView's half of the wiring — that the
  // callback reaches the outline and creates the typed task — is still covered
  // here (#2733).
  TaskListPanel: (props: {
    scrollRef: RefObject<HTMLDivElement | null>;
    tasks: Task[];
    onCommitDraftRow?: (name: string, opts?: { onError?: () => void }) => void;
    onAppendTaskAtEnd?: () => void;
    onAddPhaseFirstChild?: (taskId: string) => void;
    appendAtEndReadOnly?: boolean;
    phaseInWaitingIds?: Set<string>;
    readOnly?: boolean;
  }) => {
    panelProps = props as typeof panelProps;
    const {
      tasks,
      onCommitDraftRow,
      onAppendTaskAtEnd,
      onAddPhaseFirstChild,
      appendAtEndReadOnly,
      phaseInWaitingIds,
      readOnly,
      scrollRef,
    } = props;
    panelRenders.push(tasks.map((t) => t.id));
    return (
      <div
        ref={scrollRef}
        data-testid="task-list-panel"
        data-phase-in-waiting={[...(phaseInWaitingIds ?? [])].sort().join(',')}
        // #3809: the panel-level flag the row uses to keep rename/menu items
        // present-but-inert in Read mode. Asserted directly because the row
        // itself is not rendered by this stub.
        data-read-only={readOnly ? 'true' : 'false'}
      >
        {tasks.map((t) => (
          <div key={t.id}>{t.name}</div>
        ))}
        {onCommitDraftRow && (
          <button type="button" onClick={() => onCommitDraftRow('Pour foundations')}>
            commit-draft
          </button>
        )}
        {/* #2957: the footer's own rendering has its own spec — this stub covers
          ScheduleView's half, that the callback exists at all and appends at the
          top level regardless of the cursor. */}
        {onAppendTaskAtEnd && (
          <button
            type="button"
            data-read-only={appendAtEndReadOnly ? 'true' : 'false'}
            onClick={onAppendTaskAtEnd}
          >
            append-at-end
          </button>
        )}
        {/* The ghost "⊕ Add first item to this phase" affordance lives on
          `TaskListRow`; this stub covers ScheduleView's half — that the create it
          fires announces itself like every other insert (#3018). `t1` is the
          fixture's phase row. */}
        {onAddPhaseFirstChild && (
          <button type="button" onClick={() => onAddPhaseFirstChild('t1')}>
            add-phase-first-child
          </button>
        )}
      </div>
    );
  },
}));
// Set to render the real mobile surface, for a test about what a phone reader is offered.
let mockRealMobile = false;
vi.mock('./mobile/MobileSchedule', async (orig) => {
  const actual = await orig<typeof import('./mobile/MobileSchedule')>();
  return {
    MobileSchedule: (props: ComponentProps<typeof actual.MobileSchedule>) =>
      mockRealMobile ? (
        <actual.MobileSchedule {...props} />
      ) : (
        <div
          data-testid="mobile-schedule"
          data-seeding={String(props.seeding ?? false)}
          data-template-apply={String(props.templateApply !== undefined)}
        >
          <button type="button" onClick={props.onAddTask}>
            mobile add task
          </button>
        </div>
      ),
  };
});
vi.mock('./NextStrip', () => ({ NextStrip: () => <div data-testid="next-strip" /> }));
vi.mock('./TaskDetailDrawer', () => ({
  TaskDetailDrawer: ({
    task,
    onClose,
  }: {
    task: { id: string; name: string } | null;
    onClose: () => void;
  }) =>
    task ? (
      <div role="dialog" aria-label={`Task drawer ${task.name}`}>
        <button type="button" onClick={onClose}>
          Close drawer
        </button>
      </div>
    ) : null,
}));
vi.mock('@/features/board/TaskFormModal', () => ({
  TaskFormModal: ({
    isMilestone,
    onClose,
    onCreated,
  }: {
    isMilestone?: boolean;
    onClose: () => void;
    onCreated?: (id: string) => void;
  }) => (
    <div role="dialog" aria-label={isMilestone ? 'Milestone form' : 'Task form'}>
      <button type="button" onClick={onClose}>
        Close form
      </button>
      {onCreated && (
        <button type="button" onClick={() => onCreated('t6')}>
          simulate created
        </button>
      )}
    </div>
  ),
}));
type StubItem = {
  kind: string;
  id: string;
  label: string;
  disabled?: boolean;
  onSelect?: () => void;
  checked?: boolean;
  onChange?: (v: boolean) => void;
};
// The real component takes EITHER a flat `items` list or grouped `sections`
// (#3076). A stub that reads only `items` throws the moment the Schedule
// toolbar starts passing sections — which is exactly what happened, so it
// flattens both here rather than knowing which API the caller used.
//
// It also renders the TRIGGER and the CHECKBOX items, which it did not until
// #3263. Both omissions were invisible while every cluster using this component
// was a menu whose trigger was an anonymous `···` — but the mode chip's trigger
// *is* the control (it carries the value and the test id), and its Read/Author
// item is a checkbox. A stub that drops them makes the mode unfindable and
// unclickable in jsdom while the real toolbar renders it fine.
vi.mock('@/components/toolbar/ToolbarOverflowMenu', () => ({
  ToolbarOverflowMenu: ({
    triggerAriaLabel,
    triggerLabel,
    triggerTestId,
    items,
    sections,
  }: {
    triggerAriaLabel: string;
    triggerLabel?: ReactNode;
    triggerTestId?: string;
    items?: StubItem[];
    sections?: { id: string; label: string; items: StubItem[] }[];
  }) => (
    <div role="group" aria-label={triggerAriaLabel}>
      <button type="button" data-testid={triggerTestId} aria-label={triggerAriaLabel}>
        {triggerLabel}
      </button>
      {(sections ? sections.flatMap((s) => s.items) : (items ?? [])).map((it) =>
        it.kind === 'action' ? (
          <button
            key={it.id}
            type="button"
            role="menuitem"
            disabled={it.disabled}
            onClick={it.onSelect}
          >
            {it.label}
          </button>
        ) : it.kind === 'checkbox' ? (
          <button
            key={it.id}
            type="button"
            role="menuitemcheckbox"
            aria-checked={it.checked}
            disabled={it.disabled}
            onClick={() => it.onChange?.(!it.checked)}
          >
            {it.label}
          </button>
        ) : null,
      )}
    </div>
  ),
}));
vi.mock('./ScheduleDisplayMenu', () => ({
  ScheduleDisplayMenu: (p: {
    showCpOnly: boolean;
    setShowCpOnly: (v: boolean) => void;
    showCriticalOnly: boolean;
    setShowCriticalOnly: (v: boolean) => void;
    focusModeEnabled: boolean;
    setFocusModeEnabled: (v: boolean) => void;
    showMilestonesOnly: boolean;
    setShowMilestonesOnly: (v: boolean) => void;
    chart?: { setBaselineBarsVisible?: (v: boolean) => void };
  }) => (
    <div data-testid="display-menu">
      {p.chart?.setBaselineBarsVisible ? (
        <button type="button" onClick={() => p.chart?.setBaselineBarsVisible?.(false)}>
          Baseline bars
        </button>
      ) : null}
      <button type="button" onClick={() => p.setShowCriticalOnly(!p.showCriticalOnly)}>
        toggle-crit
      </button>
      <button type="button" onClick={() => p.setShowMilestonesOnly(!p.showMilestonesOnly)}>
        toggle-ms
      </button>
    </div>
  ),
}));
vi.mock('./ScheduleAddMilestoneButton', () => ({
  ScheduleAddMilestoneButton: ({
    onAddMilestone,
    disabled,
  }: {
    onAddMilestone: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onAddMilestone} disabled={disabled}>
      + Milestone
    </button>
  ),
}));
vi.mock('./ScheduleAddPhaseButton', () => ({
  ScheduleAddPhaseButton: ({
    onAddPhase,
    disabled,
  }: {
    onAddPhase: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onAddPhase} disabled={disabled}>
      + Phase
    </button>
  ),
}));
vi.mock('./ScheduleForecastBar', () => ({
  ScheduleForecastBar: () => <div data-testid="forecast-bar" />,
}));
vi.mock('./MobileMonteCarloCard', () => ({
  MobileMonteCarloCard: () => <div data-testid="mobile-mc" />,
}));
const chipCounts = vi.hoisted(() => [] as number[]);
vi.mock('./ScheduleSummaryChip', () => ({
  ScheduleSummaryChip: ({ visibleTasks }: { visibleTasks: unknown[] }) => {
    chipCounts.push(visibleTasks.length);
    return null;
  },
}));

vi.mock('./ScheduleViewModeToggle', () => ({ ScheduleViewModeToggle: () => null }));
vi.mock('./QuarterModeControl', () => ({ QuarterModeControl: () => null }));
vi.mock('./ZoomControl', () => ({ ZoomControl: () => null }));
vi.mock('./ScheduleLegend', () => ({ ScheduleLegend: () => null }));
vi.mock('./ScheduleLegendToggle', () => ({ ScheduleLegendToggle: () => null }));
vi.mock('./MonteCarloGanttMarkers', () => ({ MonteCarloGanttMarkers: () => null }));
vi.mock('./MilestonePulseOverlay', () => ({
  MilestonePulseOverlay: ({ triggerId }: { triggerId: string | null }) => (
    <span data-testid="pulse-stub" data-trigger={triggerId ?? ''} />
  ),
}));
vi.mock('./MilestoneDeltaTooltip', () => ({
  MilestoneDeltaTooltip: () => null,
  MilestoneDeltaAnchor: () => null,
}));
const datePopoverMock = vi.hoisted(() => ({
  confirm: null as ((newStart: string) => void) | null,
  taskId: null as string | null,
}));
vi.mock('./DateInputPopover', () => ({
  DateInputPopover: (p: { task: Task | null; onConfirm: (newStart: string) => void }) => {
    datePopoverMock.confirm = p.onConfirm;
    datePopoverMock.taskId = p.task?.id ?? null;
    return null;
  },
}));
vi.mock('./UnscheduledGutter', () => ({ UnscheduledGutter: () => null }));
vi.mock('./PendingCrossProjectReview', () => ({ PendingCrossProjectReview: () => null }));
vi.mock('@/features/project/RecalculatingBadge', () => ({ RecalculatingBadge: () => null }));
vi.mock('./ScheduleCommitPopover', () => ({ ScheduleCommitPopover: () => null }));
vi.mock('./BeforeProjectStartDialog', () => ({ BeforeProjectStartDialog: () => null }));
vi.mock('./ScheduleDependencyPicker', () => ({ ScheduleDependencyPicker: () => null }));
vi.mock('./export/ScheduleExportDialog', () => ({ ScheduleExportDialog: () => null }));
vi.mock('./export/SchedulePrintLayout', () => ({ SchedulePrintLayout: () => null }));
vi.mock('@/components/import/ImportModal', () => ({
  ImportModal: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog" aria-label="Import modal">
      <button type="button" onClick={onClose}>
        Close import
      </button>
    </div>
  ),
}));
vi.mock('@/features/share/ShareViewDialog', () => ({ ShareViewDialog: () => null }));
vi.mock('./BaselineManagerModal', () => ({ BaselineManagerModal: () => null }));
vi.mock('./CaptureBaselineConfirmDialog', () => ({ CaptureBaselineConfirmDialog: () => null }));
vi.mock('@/features/taskDelete/useTaskDelete', async (original) => ({
  ...(await original<typeof import('@/features/taskDelete/useTaskDelete')>()),
  useTaskDelete: () => ({ deleteTasks: deleteTaskMutate, undo: vi.fn(), isPending: false }),
}));

// Import AFTER mocks so the mocked modules resolve.
import {
  ScheduleView,
  schedulePanelWidth,
  scheduleOutlineRendered,
  resolveScheduleSeeding,
} from './ScheduleView';

/**
 * The Schedule's transient status surface (toast / export progress).
 *
 * ScheduleView legitimately holds more than one `role="status"` node since
 * ADR-0784 added the always-mounted reconciliation live region — and a second
 * since #3018 gave the outline's structural-act region its declared `role`.
 * A bare `getByRole('status')` is therefore ambiguous. Exclude the other two by
 * testid rather than loosening the assertion; `getActLiveRegion` below is how a
 * test reaches the structural-act one on purpose.
 */
function getScheduleStatus(): HTMLElement {
  const regions = screen.getAllByRole('status').filter(
    (n) =>
      n.getAttribute('data-testid') !== 'reconcile-live' &&
      n.getAttribute('data-testid') !== 'schedule-act-live' &&
      // The toolbar's demotion announcer (#3076) — mounted unconditionally
      // so the region is already in the a11y tree when its text changes, so
      // it is always present and never the one these tests mean.
      n.getAttribute('data-testid') !== 'schedule-demotion-live' &&
      // What density leaves off the chart (#5134); always mounted, like the above.
      n.getAttribute('data-testid') !== 'schedule-density-status',
  );
  expect(regions).toHaveLength(1);
  return regions[0];
}

/**
 * The outline's structural-act live region (#2948, #3018).
 *
 * Every structural gesture routes one sentence through here. Located by its
 * declared `role="status"` — which is the contract #3018 restored — rather than
 * by scraping every `[aria-live="polite"]` node on the screen, which is what a
 * test had to do while the role was missing.
 */
function getActLiveRegion(): HTMLElement {
  return screen.getByTestId('schedule-act-live');
}

/**
 * Turn on the Phase / Group / Ungroup toolbar buttons (#2955).
 *
 * They ship **off** — `⌥⌘G` and `⇥` already make phases, so the #2959 persona panel took
 * the leaner reading — and the preference is per-user, per-project `localStorage`. A test
 * that asserts on those buttons therefore opts in the same way a user does through the
 * Display menu's Outline section. Call before `renderSchedule`: the hook hydrates once.
 */
const DISPLAY_OPTIONS_KEY = 'trueppm.schedule.displayOptions.test-user-1.project-1';

/** Merge into the stored preference — two opt-ins in one test must not clobber each other. */
function seedDisplayOptions(options: Record<string, boolean>): void {
  const raw = window.localStorage.getItem(DISPLAY_OPTIONS_KEY);
  const prior = raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  window.localStorage.setItem(DISPLAY_OPTIONS_KEY, JSON.stringify({ ...prior, ...options }));
}

function enableStructureButtons(): void {
  seedDisplayOptions({ structureButtons: true });
}

/**
 * Pin `+ Milestone` into the toolbar (#3115).
 *
 * It ships in the `···` menu now, for the same reason the structure buttons do.
 * Every test below that names the *button* has to opt in — including the ones
 * asserting a Viewer or Scheduler does **not** get it. Those are role-gate
 * regression nets, and without this they would pass on the default placement
 * instead of on the gate, which is a green test proving nothing.
 */
/**
 * Flip Read ⇄ Author through the merged mode chip (#3263).
 *
 * The chip STATES the mode on its trigger and CHANGES it from its popover, so a
 * toggle is two acts rather than the one click `AuthorModePill` took. Wrapped so
 * the ~10 call sites assert on the mode's behaviour rather than each re-encoding
 * the chip's composition.
 */
async function toggleAuthorMode(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByTestId('schedule-mode-chip'));
  await user.click(screen.getByRole('menuitemcheckbox', { name: /Author mode/ }));
}

function pinMilestoneButton(): void {
  seedDisplayOptions({ pinMilestone: true });
}

function renderSchedule(initialEntries: string[] = ['/']) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree = () => (
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={initialEntries}>
        <ScheduleView />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree());
  // For the module-level data mocks: change one, then render the same view again.
  return { ...view, rerenderSchedule: () => view.rerender(tree()) };
}

pinShellV1();

beforeEach(() => {
  mockPasteMany = null;
  undoTemplateApplyMock.mockClear();
  undoStructuralMock.mockClear();
  mockTasks = FIXTURE_TASKS;
  mockLinks = FIXTURE_LINKS;
  matchPending = false;
  matchAsked = [];
  mockIsLoading = false;
  mockIsSlim = false;
  mockLinksStatus = undefined;
  mockError = null;
  mockRole = ROLE_MEMBER;
  mockCanAuthorOverride = undefined;
  mockRoleError = false;
  mockArchived = false;
  mockSurfaces = { monte_carlo: true, baselines: true };
  mockApplicationStatus = 'success';
  mockApplicationUnreadable = false;
  mockProjectId = 'project-1';
  mockBreakpoint = 'lg';
  mockMobile = false;
  mockRealMobile = false;
  mockIsExporting = false;
  mockExportError = null;
  mockEffectiveMethodology = undefined;
  capturedKeyBindings = {};
  capturedBuildMode = null;
  exportProjectMock.mockReset();
  createTaskMutate.mockClear();
  createTaskMutateAsync.mockClear();
  // Same reason as `reorderTaskMutate` below: uncleared, one test's `mock.calls[0]`
  // is an earlier test's call, and a "was not called" assertion reads the leak.
  bulkCreateMutate.mockClear();
  nextBulkCreateError = null;
  nextBulkCreateApplies = true;
  // Never cleared before #3018, so `reorderTaskMutate.mock.calls[0]` in one test was
  // an EARLIER test's call — whose captured `onError` closes over an unmounted
  // render's live-region ref. The trail (a module singleton) still recorded, so the
  // leak read as "the sentence reached the trail but not the screen reader".
  reorderTaskMutate.mockClear();
  nextCreateTaskFails = false;
  createTaskCounter = 0;
  deleteTaskMutate.mockReset();
  updateTaskMutate.mockReset();
  updateTaskMutateAsync.mockClear();
  updateTaskMutateAsync.mockImplementation(() => Promise.resolve({}));
  groupTasksMutate.mockClear();
  ungroupTasksMutate.mockClear();
  nextGroupingError = null;
  // The trail is a module singleton — a previous test's act would otherwise be
  // counted as this one's.
  useTrailStore.getState().clear();
  // Display options persist per-user per-project (#2955), so `enableStructureButtons`
  // in one test would otherwise make the default-off assertion in another pass
  // vacuously — the failure mode that hides a ruling nobody re-checks.
  window.localStorage.removeItem('trueppm.schedule.displayOptions.test-user-1.project-1');
  // Author/Read also persists per-user per-project. Three describes already cleared it
  // in their own `beforeEach`; a test that toggles the pill anywhere else silently put
  // every LATER test in the file into Read mode, which reads as eight unrelated
  // failures. Clearing it once here is the version that cannot be forgotten.
  window.localStorage.removeItem('trueppm.schedule.authorMode.test-user-1.project-1');
  // The baselined-Author acknowledgment persists the same way (#3748).
  window.localStorage.removeItem('trueppm.schedule.baselineAck.test-user-1.project-1');
  mockDrawn = {};
  mockBaselines = [];
  mockBaselineDatesLoaded = true;
  createBaselineMutate.mockReset();
  addDepMutate.mockReset();
  toastInfo.mockReset();
  toastError.mockReset();
  toastSuccess.mockReset();
  Object.values(fakeEngine).forEach((v) => {
    if (typeof v === 'function' && 'mockReset' in v) (v as ReturnType<typeof vi.fn>).mockReset();
  });
  fakeEngine.on.mockImplementation(() => vi.fn());
  // Reset shared zustand singletons so state doesn't leak across tests.
  useScheduleStore.setState({
    selectedTaskId: null,
    scheduleError: null,
    scheduleActionToast: null,
  });
  useWbsStore.setState({ expandedIds: new Set<string>() });
  useDragStore.setState({ phase: 'idle' });
  // jsdom canvas: make canvasIsSupported() report true by default.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ScheduleView — top-level states', () => {
  it('renders the query error state when task loading fails', () => {
    mockError = new Error('boom');
    renderSchedule();
    expect(screen.getByText(/couldn't load tasks/i)).toBeInTheDocument();
    expect(screen.queryByRole('toolbar', { name: 'Schedule toolbar' })).toBeNull();
  });

  it('renders the loading skeleton while tasks load', () => {
    mockIsLoading = true;
    mockTasks = null;
    renderSchedule();
    expect(screen.getByLabelText('Loading Schedule')).toBeInTheDocument();
  });

  it('renders the canvas-unsupported fallback table', () => {
    (HTMLCanvasElement.prototype.getContext as ReturnType<typeof vi.fn>).mockReturnValue(null);
    renderSchedule();
    // Fallback table headers + a task row rendered as plain text.
    expect(screen.getByRole('columnheader', { name: 'Item' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Finish' })).toBeInTheDocument();
    // The fallback table itself carries the task row (as does the stubbed panel).
    const table = screen.getByRole('table');
    expect(within(table).getByText('Discovery & Design')).toBeInTheDocument();
    expect(within(table).getAllByText('10d').length).toBeGreaterThan(0);
    // The interactive canvas timeline never mounts in the fallback branch.
    expect(screen.queryByTestId('canvas-timeline')).toBeNull();
  });
});

describe('ScheduleView — empty state', () => {
  it('opens with a live draft row and creates the typed task (#2733)', async () => {
    // #2733 deleted the "No items yet / Add first item" card. A card is a thing
    // you must dismiss before you can work; the outline now opens with the caret
    // already in row 1, so the first keystroke is the first task.
    const user = userEvent.setup();
    mockTasks = [];
    mockLinks = [];
    renderSchedule();

    await user.click(screen.getByRole('button', { name: 'commit-draft' }));

    // The draft row now routes through the same create shape as the outline's
    // own insert (#2952): `parent_id` from the insertion point, and an
    // `onError` so a failed create on a blank project is not silent.
    expect(createTaskMutate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Pour foundations', duration: 1, parent_id: null }),
      expect.objectContaining({ onError: expect.any(Function) as unknown }),
    );
  });

  // #2682/#2733: the blank canvas is reachable by every desktop role, so a Viewer
  // must not get a caret in a field that cannot save, nor fill options that all
  // write. They get a static line and the read-only facts instead.
  it('gives a read-only viewer no draft input and no fill options', () => {
    mockTasks = [];
    mockLinks = [];
    mockRole = ROLE_VIEWER;
    renderSchedule();
    expect(screen.queryByRole('button', { name: 'commit-draft' })).toBeNull();
    expect(screen.queryByText(/other ways to fill it/i)).not.toBeInTheDocument();
    // ...but the facts still render — a Viewer should still see what this project is.
    expect(screen.getByText(/this project/i)).toBeInTheDocument();
  });

  // #2619: AGILE hides this route's nav entry, but it stays reachable by direct
  // URL — the bug was the cold-start CTA never saying so.
  it('shows the methodology-mismatch empty state on an AGILE project', () => {
    mockTasks = [];
    mockLinks = [];
    mockEffectiveMethodology = 'AGILE';
    renderSchedule();
    expect(screen.getByText('No dated work to show yet')).toBeInTheDocument();
    expect(screen.queryByText(/no items yet/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to Grid' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to Sprints' })).toBeInTheDocument();
    expect(screen.queryByText(/part of this project/i)).not.toBeInTheDocument();
    // …and no outline beside it (#2960). The card says this view does not apply
    // to this project; a live draft row next to it would invite the author to
    // fill in a form the card just said is not part of their workflow.
    expect(screen.queryByTestId('task-list-panel')).toBeNull();
  });

  // #2619 finding A: the empty state above was the ONLY mismatch signal on this
  // surface, so a project with a REAL CPM schedule flipped to AGILE said nothing
  // at all — the worse of the two states, because there is committed work in it.
  it('warns on a POPULATED schedule under AGILE, and still renders the outline', () => {
    mockEffectiveMethodology = 'AGILE';
    renderSchedule();
    expect(
      screen.getByText(/This project is configured as Agile, but it already has a schedule/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review methodology' })).toBeInTheDocument();
    // The work itself is never hidden — the route stays reachable by design.
    expect(screen.getByTestId('task-list-panel')).toBeInTheDocument();
    // Disjointness: the banner and the empty state never co-occur.
    expect(screen.queryByText('No dated work to show yet')).not.toBeInTheDocument();
  });

  it('shows no banner on a populated schedule under HYBRID', () => {
    mockEffectiveMethodology = 'HYBRID';
    renderSchedule();
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it("shows no banner on an EMPTY schedule under AGILE — that is the empty state's job", () => {
    mockTasks = [];
    mockLinks = [];
    mockEffectiveMethodology = 'AGILE';
    renderSchedule();
    expect(screen.getByText('No dated work to show yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  // Rule 388 — the one most likely to regress. The banner gates on the
  // UNFILTERED `allTasks`, never on `visibleTasks`: it is a statement about the
  // PROJECT, not about the active filter. `?ms=1` with no milestone rows empties
  // `visibleTasks` while `allTasks` still holds the schedule, so a gate written
  // against `visibleTasks` would silence the warning on a real schedule and this
  // test is what catches it.
  it('keeps warning under AGILE when a filter hides every row (#388 denominator)', () => {
    mockEffectiveMethodology = 'AGILE';
    mockTasks = [
      {
        ...FIXTURE_TASKS[0],
        id: 'leaf-1',
        parentId: null,
        isSummary: false,
        isMilestone: false,
        isCritical: false,
      },
    ];
    mockLinks = [];
    renderSchedule(['/?ms=1']);
    // The filter emptied the rendered set…
    expect(screen.getByText('No dated work to show yet')).toBeInTheDocument();
    // …but the project still HAS a schedule, so the banner must stand.
    expect(
      screen.getByText(/This project is configured as Agile, but it already has a schedule/),
    ).toBeInTheDocument();
  });

  it('draws the blank canvas on a non-AGILE project (#2733)', () => {
    mockTasks = [];
    mockLinks = [];
    mockEffectiveMethodology = 'HYBRID';
    renderSchedule();
    // The horizon and the project's own facts, not a card.
    expect(screen.getByRole('button', { name: 'commit-draft' })).toBeInTheDocument();
    expect(screen.getByText(/this project/i)).toBeInTheDocument();
    expect(screen.queryByText('No dated work to show yet')).not.toBeInTheDocument();
    // The counterpart to the AGILE case above: an empty NON-agile project keeps
    // its outline, so the AGILE suppression cannot regress into "never render
    // the panel when empty" with both tests still green (#2960).
    expect(screen.getByTestId('task-list-panel')).toBeInTheDocument();
  });
});

describe('ScheduleView — populated desktop', () => {
  it('renders the toolbar and the canvas timeline with tasks + links', () => {
    renderSchedule();
    expect(screen.getByRole('toolbar', { name: 'Schedule toolbar' })).toBeInTheDocument();
    expect(screen.getByTestId('canvas-timeline')).toHaveTextContent('canvas:7:5');
    expect(screen.getByTestId('task-list-panel')).toBeInTheDocument();
  });

  it('toggles the create-task modal from the toolbar + button', async () => {
    const user = userEvent.setup();
    renderSchedule();
    const addBtn = screen.getByRole('button', { name: 'Add item' });
    expect(addBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(addBtn);
    expect(screen.getByRole('dialog', { name: 'Task form' })).toBeInTheDocument();
    expect(addBtn).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens the milestone form from the "+ Milestone" button', async () => {
    pinMilestoneButton();
    const user = userEvent.setup();
    renderSchedule();
    await user.click(screen.getByRole('button', { name: '+ Milestone' }));
    expect(screen.getByRole('dialog', { name: 'Milestone form' })).toBeInTheDocument();
  });

  it('creates a task and wraps it into a phase from the "+ Phase" button (#2955)', async () => {
    const user = userEvent.setup();
    enableStructureButtons();
    renderSchedule();
    await user.click(screen.getByRole('button', { name: '+ Phase' }));
    expect(createTaskMutate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'New item' }),
      expect.anything(),
    );
    expect(groupTasksMutate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Untitled phase' }),
      expect.anything(),
    );
  });

  it('hides the three structure buttons until the Display option turns them on (#2955)', () => {
    pinMilestoneButton();
    // The default is a ruling, not an omission: ⌥⌘G and ⇥ already make phases, so the
    // buttons are the discoverable route rather than permanent toolbar width. A ruling
    // nothing asserts is one the next toolbar change quietly reverses.
    renderSchedule();
    expect(screen.queryByRole('button', { name: '+ Phase' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-rows-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ungroup-rows-button')).not.toBeInTheDocument();
    // "+ Task" and "+ Milestone" are NOT part of the gated group.
    expect(screen.getByRole('button', { name: '+ Milestone' })).toBeInTheDocument();
  });

  describe('baseline ghost bars wiring (#3821)', () => {
    it('names a non-active drawn baseline in the chip (#5609)', () => {
      const drawn = { id: 'bl-0', name: 'Baseline 1', is_active: false };
      mockDrawn = { baseline: drawn, isNonActive: true, dates: new Map() };
      renderSchedule();
      expect(screen.getByTestId('drawn-baseline-chip')).toHaveTextContent(
        'Showing Baseline 1 · no active baseline',
      );
    });

    it('says once that an unknown ?baseline= no longer exists (#5609)', () => {
      mockDrawn = { unknownId: 'gone' };
      renderSchedule();
      expect(toastInfo).toHaveBeenCalledWith(
        'That baseline no longer exists. Showing the active baseline.',
      );
    });

    it('offers "Baseline bars" only when the project has a baseline to draw', () => {
      mockBaselines = [];
      const { unmount } = renderSchedule();
      expect(screen.queryByText('Baseline bars')).not.toBeInTheDocument();
      expect(screen.getByTestId('canvas-timeline')).toHaveAttribute('data-baseline-bars', 'off');
      unmount();

      mockBaselines = [{ id: 'bl-1', name: 'Baseline v1', is_active: true }];
      renderSchedule();
      expect(screen.getByText('Baseline bars')).toBeInTheDocument();
      expect(screen.getByTestId('canvas-timeline')).toHaveAttribute('data-baseline-bars', 'on');
    });

    it('arriving with ?baseline= turns saved-off bars on, and they can be turned off again (#5609)', async () => {
      const user = userEvent.setup();
      const key = 'trueppm.schedule.chartDisplay.v1';
      window.localStorage.setItem(key, JSON.stringify({ baselineBarsVisible: false }));
      mockBaselines = [{ id: 'bl-1', name: 'Baseline v1', is_active: true }];
      renderSchedule(['/?baseline=bl-1']);
      const canvas = screen.getByTestId('canvas-timeline');
      expect(canvas).toHaveAttribute('data-baseline-bars', 'on');
      await user.click(screen.getByText('Baseline bars'));
      expect(canvas).toHaveAttribute('data-baseline-bars', 'off');
      window.localStorage.removeItem(key);
    });

    it('keeps the menu item but draws nothing while the baseline detail is still loading', () => {
      mockBaselines = [{ id: 'bl-1', name: 'Baseline v1', is_active: true }];
      mockBaselineDatesLoaded = false;
      renderSchedule();
      expect(screen.getByText('Baseline bars')).toBeInTheDocument();
      // The canvas flag also feeds the legend row: off means no "Baseline (planned)".
      expect(screen.getByTestId('canvas-timeline')).toHaveAttribute('data-baseline-bars', 'off');
    });
  });

  it('scrolls the engine to today when the Today button is clicked', async () => {
    const user = userEvent.setup();
    renderSchedule();
    // Engine is wired via the CanvasScheduleTimeline stub's onEngineReady.
    await waitFor(() => expect(fakeEngine.on).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Today' }));
    expect(fakeEngine.scrollToDate).toHaveBeenCalled();
  });
});

describe('ScheduleView — read-only vs authoring gates', () => {
  // The Author/Read preference persists per-user per-project, so a test that
  // toggles it leaks into every later test in the file unless it is cleared
  // here (the Author/Read describe below clears the same key for the same
  // reason).
  beforeEach(() => {
    window.localStorage.removeItem('trueppm.schedule.authorMode.test-user-1.project-1');
  });

  it('gives a viewer no authoring apparatus at all — absent, not disabled (#2949)', () => {
    pinMilestoneButton();
    mockRole = ROLE_VIEWER;
    renderSchedule();
    // A viewer is not "in Read mode": there is no mode, because nothing is on
    // offer. Offering a control and then refusing it teaches them the product
    // is broken, so the create controls and the mode toggle are gone entirely.
    expect(screen.queryByRole('button', { name: '+ Milestone' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Phase' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add item' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('schedule-mode-chip')).not.toBeInTheDocument();
  });

  it('tells a viewer what to do instead, once', () => {
    mockRole = ROLE_VIEWER;
    renderSchedule();
    const badge = screen.getByTestId('schedule-view-only');
    expect(badge).toHaveTextContent('View only');
    expect(badge).toHaveTextContent('Ask the project owner for edit rights');
  });

  it('hides the create controls for an EDITOR who chose Read, and keeps the way back (#3748)', async () => {
    pinMilestoneButton();
    // Still not the state above: an editor keeps the chip, which leads the bar
    // and says how to get back, instead of the View-only badge. What changed in
    // #3748 is that the dimmed create controls beside it are gone.
    const user = userEvent.setup();
    mockRole = ROLE_MEMBER;
    renderSchedule();
    await toggleAuthorMode(user);
    expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(
      'Read only · Switch to Author to edit',
    );
    expect(screen.queryByRole('button', { name: '+ Milestone' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add item' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('schedule-view-only')).not.toBeInTheDocument();
  });

  it('enables milestone + phase authoring for a member', () => {
    pinMilestoneButton();
    mockRole = ROLE_MEMBER;
    enableStructureButtons();
    renderSchedule();
    expect(screen.getByRole('button', { name: '+ Milestone' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '+ Phase' })).toBeEnabled();
  });

  it('gives a viewer no Group / Ungroup even with the Display option on (#2949, rule 302)', () => {
    // The option governs *chrome*, never rights. Absence, not a disabled control.
    mockRole = ROLE_VIEWER;
    enableStructureButtons();
    renderSchedule();
    expect(screen.queryByTestId('group-rows-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ungroup-rows-button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Phase' })).not.toBeInTheDocument();
  });
});

describe('ScheduleView — three insert affordances (#2957)', () => {
  beforeEach(() => {
    window.localStorage.removeItem('trueppm.schedule.authorMode.test-user-1.project-1');
  });

  it('appends at the TOP level from the footer, whatever the cursor is on', async () => {
    // The whole defect: a control at the foot of the list that quietly did the
    // cursor's bidding. `t3` is a child of the `t1` summary, so an affordance
    // that honored the selection would post `parent_id: 't1'`.
    const user = userEvent.setup();
    mockRole = ROLE_MEMBER;
    renderSchedule();
    act(() => {
      useScheduleStore.setState({ selectedTaskId: 't3' });
    });
    await user.click(screen.getByRole('button', { name: 'append-at-end' }));
    expect(createTaskMutate).toHaveBeenCalledWith(
      expect.objectContaining({ parent_id: null }),
      expect.anything(),
    );
  });

  it('does not re-derive the row list when the selection changes outside shell v2', () => {
    renderSchedule();
    const before = flattenVisibleSpy.mock.calls.length;
    act(() => {
      useScheduleStore.setState({ selectedTaskId: 't3' });
    });
    act(() => {
      useScheduleStore.setState({ scrollToTaskId: 't2' });
    });
    expect(flattenVisibleSpy.mock.calls.length).toBe(before);
  });

  it('gives a viewer no footer at all — absent, not disabled', () => {
    mockRole = ROLE_VIEWER;
    renderSchedule();
    expect(screen.queryByRole('button', { name: 'append-at-end' })).not.toBeInTheDocument();
  });

  it('keeps the footer present and inert for an editor who chose Read', async () => {
    const user = userEvent.setup();
    mockRole = ROLE_MEMBER;
    renderSchedule();
    await toggleAuthorMode(user);
    expect(screen.getByRole('button', { name: 'append-at-end' })).toHaveAttribute(
      'data-read-only',
      'true',
    );
  });

  it('refuses the append in Read mode even if the control is reached', async () => {
    // The stub button is not disabled, so the click reaches the handler — which
    // is the point: the guard, not the styling, is what stops the write.
    const user = userEvent.setup();
    mockRole = ROLE_MEMBER;
    renderSchedule();
    await toggleAuthorMode(user);
    createTaskMutate.mockClear();
    await user.click(screen.getByRole('button', { name: 'append-at-end' }));
    expect(createTaskMutate).not.toHaveBeenCalled();
  });

  it('states nothing and opens the create form when nothing is focused', async () => {
    // No focused row means no row to land after — the toolbar says so by saying
    // nothing, rather than borrowing the footer's append-at-the-end behavior.
    const user = userEvent.setup();
    mockRole = ROLE_MEMBER;
    renderSchedule();
    expect(screen.queryByTestId('schedule-insert-target')).not.toBeInTheDocument();
    const addBtn = screen.getByRole('button', { name: 'Add item' });
    expect(addBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(addBtn);
    expect(screen.getByRole('dialog', { name: 'Task form' })).toBeInTheDocument();
  });
});

describe('ScheduleView — ?author= deep link (#2952)', () => {
  it('creates a task from ?author=task for an editor', () => {
    mockRole = ROLE_MEMBER;
    renderSchedule(['/?author=task']);
    expect(createTaskMutate).toHaveBeenCalledWith(expect.anything(), expect.anything());
  });

  it('spends ?author=task without creating anything for a viewer', () => {
    mockRole = ROLE_VIEWER;
    renderSchedule(['/?author=task']);
    expect(createTaskMutate).not.toHaveBeenCalled();
  });

  // The regression rule 246 (query-error-unhandled) caught: `useCurrentUserRole`
  // sets `isLoading: false` once a `retry: false` read fails, so gating only on
  // `isLoading` reads a blipped request as "resolved: read-only" — the link
  // gets marked spent and consumed forever, identically to the #2909/#2961
  // defect this same hook exists to prevent elsewhere in ScheduleView.
  it('does not spend ?author=task on a failed role read — the link survives to the next resolved render (#2909, #2961)', () => {
    mockRole = null;
    mockRoleError = true;
    const { rerender } = renderSchedule(['/?author=task']);

    expect(createTaskMutate).not.toHaveBeenCalled();

    // The blip clears (e.g. a fresh mount re-queries). Because the failed read
    // was never treated as a verdict, the link is still live.
    mockRole = ROLE_MEMBER;
    mockRoleError = false;
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/?author=task']}>
          <ScheduleView />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(createTaskMutate).toHaveBeenCalled();
  });
});

describe('ScheduleView — project actions menu (role-gated)', () => {
  it('exposes Import / Share / Capture baseline for an admin', () => {
    mockRole = ROLE_ADMIN;
    renderSchedule();
    const menu = screen.getByRole('group', { name: 'Project actions' });
    expect(menu).toHaveTextContent('Import from MS Project…');
    expect(menu).toHaveTextContent('Share this schedule…');
    expect(menu).toHaveTextContent('Capture baseline');
  });

  it('hides admin-only actions for a member but keeps export + baselines', () => {
    mockRole = ROLE_MEMBER;
    renderSchedule();
    const menu = screen.getByRole('group', { name: 'Project actions' });
    expect(menu).not.toHaveTextContent('Import from MS Project…');
    expect(menu).not.toHaveTextContent('Share this schedule…');
    expect(menu).toHaveTextContent('Export to MS Project (.xml)');
    expect(menu).toHaveTextContent('Baselines…');
  });

  it('fires the MS Project export from the actions menu', async () => {
    const user = userEvent.setup();
    renderSchedule();
    await user.click(screen.getByRole('menuitem', { name: 'Export to MS Project (.xml)' }));
    expect(exportProjectMock).toHaveBeenCalledTimes(1);
  });

  it('opens the import modal for an admin', async () => {
    const user = userEvent.setup();
    mockRole = ROLE_ADMIN;
    renderSchedule();
    await user.click(screen.getByRole('menuitem', { name: 'Import from MS Project…' }));
    expect(screen.getByRole('dialog', { name: 'Import modal' })).toBeInTheDocument();
  });

  // #3749: a bare `⋯` names none of the only-entry-point commands behind it.
  it('labels the trigger "Actions" at lg, inside its accessible name', () => {
    mockBreakpoint = 'lg';
    renderSchedule();
    const trigger = screen.getByRole('button', { name: 'Project actions' });
    expect(trigger).toHaveTextContent('Actions');
  });

  it('drops the visible label below lg, keeping the accessible name', () => {
    mockBreakpoint = 'md';
    renderSchedule();
    const trigger = screen.getByRole('button', { name: 'Project actions' });
    expect(trigger).not.toHaveTextContent('Actions');
  });
});

describe('ScheduleView — Monte Carlo forecast surface gating', () => {
  it('renders the forecast bar when the surface is visible', () => {
    mockSurfaces = { monte_carlo: true, baselines: true };
    renderSchedule();
    expect(screen.getByTestId('forecast-bar')).toBeInTheDocument();
  });

  it('hides the forecast bar when the surface is turned off', () => {
    mockSurfaces = { monte_carlo: false, baselines: true };
    renderSchedule();
    expect(screen.queryByTestId('forecast-bar')).toBeNull();
    expect(screen.queryByTestId('mobile-mc')).toBeNull();
  });
});

describe('ScheduleView — mobile branch', () => {
  it('renders the dedicated mobile surface and no desktop toolbar', async () => {
    const user = userEvent.setup();
    mockMobile = true;
    renderSchedule();
    expect(screen.getByTestId('mobile-schedule')).toBeInTheDocument();
    expect(screen.queryByRole('toolbar', { name: 'Schedule toolbar' })).toBeNull();
    // Mobile "add task" opens the shared create form.
    await user.click(screen.getByRole('button', { name: 'mobile add task' }));
    expect(screen.getByRole('dialog', { name: 'Task form' })).toBeInTheDocument();
  });

  it('keeps one-tap complete for a non-author whose stored preference is Read (#3260)', () => {
    // A Scheduler has no mode chip, so a stored `read` must not gate a row they may edit.
    window.localStorage.setItem('trueppm.schedule.authorMode.test-user-1.project-1', 'read');
    mockMobile = true;
    mockRealMobile = true;
    mockRole = ROLE_SCHEDULER;
    const row = FIXTURE_TASKS.find((t) => !t.isSummary && !t.isMilestone && !t.isPhase)!;
    mockTasks = [{ ...row, canEdit: true, isComplete: false }];
    renderSchedule();
    expect(
      screen.getByRole('button', { name: `Mark ${mockTasks[0].name} complete` }),
    ).toBeInTheDocument();
  });
});

describe('ScheduleView — display filters', () => {
  it('drops non-critical leaf rows when the critical-only filter is on', async () => {
    const user = userEvent.setup();
    renderSchedule();
    // All rows visible after the auto-expand effect runs.
    await screen.findByText('Frontend Build');
    await user.click(screen.getByRole('button', { name: 'toggle-crit' }));
    await waitFor(() => {
      expect(screen.queryByText('Frontend Build')).toBeNull(); // non-critical leaf t4
    });
    // Critical leaf + its summary parent remain.
    expect(screen.getByText('Discovery & Design')).toBeInTheDocument(); // critical t2
    expect(screen.getByText('Alpha Platform Upgrade')).toBeInTheDocument(); // summary t1
  });

  it('seeds the milestones-only filter from the URL', async () => {
    renderSchedule(['/?ms=1']);
    await screen.findByText('Go-Live'); // milestone t6 survives
    expect(screen.queryByText('Discovery & Design')).toBeNull(); // non-milestone leaf dropped
  });
});

describe('ScheduleView — shared filter (shell v2)', () => {
  beforeEach(() => act(() => setFeatureFlag('shell_v2', true)));
  afterEach(() => act(() => setFeatureFlag('shell_v2', false)));
  const dimmed = () => screen.getByTestId('canvas-timeline').getAttribute('data-dimmed');

  it('dims what does not match and keeps every row and arrow', async () => {
    renderSchedule(['/?critical=1']);
    await screen.findByText('Frontend Build'); // t4, not critical
    expect(dimmed()!.split(',')).toContain('t4');
    expect(dimmed()!.split(',')).not.toContain('t2');
    const all = screen.getByTestId('canvas-timeline').textContent;
    await userEvent.click(screen.getByRole('button', { name: 'Remove Critical filter' }));
    await waitFor(() => expect(dimmed()).toBe(''));
    expect(screen.getByTestId('canvas-timeline').textContent).toBe(all);
  });

  it('remembers for the Board that Mine was cleared here (#5614)', async () => {
    window.localStorage.removeItem('trueppm.boardFilter.mine.test-user-1.project-1');
    renderSchedule(['/?owner=me']);
    await screen.findByText('Frontend Build');
    await userEvent.keyboard('m');
    await waitFor(() =>
      expect(window.localStorage.getItem('trueppm.boardFilter.mine.test-user-1.project-1')).toBe(
        '0',
      ),
    );
  });

  it('removes rows only behind "Only matching rows"', async () => {
    renderSchedule(['/?critical=1']);
    await screen.findByText('Frontend Build');
    await userEvent.click(screen.getByRole('button', { name: 'Filter, 1 active' }));
    const panel = screen.getByRole('dialog', { name: /^Filters/ });
    expect(panel).toHaveTextContent('Others dimmed · no rows removed · dates unchanged');
    await userEvent.click(within(panel).getByRole('checkbox', { name: 'Only matching rows' }));
    await waitFor(() => expect(screen.queryByText('Frontend Build')).toBeNull());
    expect(screen.getByText('Discovery & Design')).toBeInTheDocument();
    expect(screen.getByText('Alpha Platform Upgrade')).toBeInTheDocument();
  });

  it('never caps a matching row, or the summary above it, out of the outline', async () => {
    const parent = FIXTURE_TASKS.find((t) => t.id === 't1')!;
    const leaf = FIXTURE_TASKS.find((t) => t.id === 't2')!;
    const child = (i: number) => ({
      ...leaf,
      id: `c${i}`,
      name: `Child ${i}`,
      wbs: `1.${i}`,
      parentId: 't1',
      isCritical: i === 13,
    });
    mockTasks = [parent, ...Array.from({ length: 13 }, (_, i) => child(i + 1))];
    mockLinks = [];
    renderSchedule(['/?critical=1']);
    expect(await screen.findByText('Child 13')).toBeInTheDocument();
    // The ten-row cap still applies to what did not match.
    expect(screen.queryByText('Child 11')).toBeNull();
  });

  it('keeps full contrast and says so when nothing matches', async () => {
    renderSchedule(['/?q=zzz']);
    expect(await screen.findByTestId('schedule-filter-zero-match')).toHaveTextContent(
      'Nothing to highlight — all rows shown at full contrast',
    );
    expect(dimmed()).toBe('');
  });

  it('reads an old crit=1 link as the shared filter, and ignores cp=1', async () => {
    renderSchedule(['/?crit=1&cp=1']);
    expect(await screen.findByRole('button', { name: 'Remove Critical filter' })).toBeVisible();
    expect(screen.getByText('Frontend Build')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-timeline').textContent).toBe(
      `canvas:${FIXTURE_TASKS.length}:${FIXTURE_LINKS.length}`,
    );
  });

  it('waits behind the skeleton, chips showing, until the first answer', () => {
    matchPending = true;
    renderSchedule(['/?critical=1']);
    expect(screen.getByRole('status', { name: 'Loading Schedule' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Critical filter' })).toBeInTheDocument();
    expect(screen.queryByTestId('canvas-timeline')).toBeNull();
  });
});

describe('ScheduleView — shared filter keys on shell v1', () => {
  it('neither dims nor asks, and leaves the keys in the URL', async () => {
    renderSchedule(['/?critical=1']);
    await screen.findByText('Frontend Build');
    expect(screen.getByTestId('canvas-timeline')).toHaveAttribute('data-dimmed', '');
    expect(matchAsked).toEqual([]);
  });
});

describe.each([false, true])('ScheduleView — recurring series (#4503), shell v2 %s', (v2) => {
  const root = (id: string, wbs: string, over: Partial<Task> = {}): Task => ({
    ...FIXTURE_TASKS.find((t) => t.id === 't2')!,
    id,
    name: id,
    wbs,
    parentId: null,
    ...over,
  });
  const occurrences = Array.from({ length: 12 }, (_, i) =>
    root(`o${i + 1}`, `${i + 3}`, { recurrenceTemplateId: 'standup' }),
  );
  const listed = () => panelRenders[panelRenders.length - 1];

  beforeEach(() => {
    act(() => setFeatureFlag('shell_v2', v2));
    chipCounts.length = 0;
    useScheduleStore.setState({ scrollToTaskId: null });
    mockTasks = [root('work', '1'), root('standup', '2'), ...occurrences];
    mockLinks = [];
  });
  afterEach(() => {
    act(() => setFeatureFlag('shell_v2', false));
  });

  it('opens on one row for the series, and lists all of it on request', async () => {
    renderSchedule();
    await screen.findByText('standup');
    expect(listed()).toEqual(['work', 'standup']);
    expect(useRecurringRowsStore.getState().groupByRowId.get('standup')?.count).toBe(12);
    // The chip counts items, not drawn rows: folding does not change it.
    // Only the first shell's toolbar has the chip.
    if (!v2) expect(chipCounts.at(-1)).toBe(14);
    act(() => useRecurringRowsStore.getState().toggle('standup'));
    expect(listed()).toHaveLength(14);
    act(() => useRecurringRowsStore.getState().toggle('standup'));
    expect(listed()).toEqual(['work', 'standup']);
  });

  it('opens the series for a jump, in the render that carries it, and keeps it open', async () => {
    renderSchedule();
    await screen.findByText('standup');
    const before = panelRenders.length;
    act(() => useScheduleStore.getState().scrollToTask('o7'));
    expect(panelRenders[before]).toContain('o7');
    act(() => useScheduleStore.getState().scrollToTask(null));
    expect(listed()).toContain('o7');
  });

  it('lists the series for a link to one of its rows', async () => {
    renderSchedule(['/#task-o7']);
    expect(await screen.findByText('o7')).toBeInTheDocument();
  });
});

describe('ScheduleView — #task- deep link reveals and pulses its row', () => {
  const scales = { start: new Date('2026-01-01T00:00:00Z'), pxPerMs: 1e-7 };
  const engine = fakeEngine as unknown as { scales: unknown };
  const parent = () => FIXTURE_TASKS.find((t) => t.id === 't1')!;
  const row = (id: string, over: Partial<Task>): Task => ({
    ...FIXTURE_TASKS.find((t) => t.id === 't2')!,
    id,
    name: id,
    plannedStart: '2026-03-02',
    ...over,
  });
  const summary = (id: string, wbs: string): Task => ({ ...parent(), id, name: id, wbs });
  /** Two root phases of 13. Shell v2 opens the first only, ten rows of it. */
  const plan = () => [
    summary('p1', '1'),
    ...Array.from({ length: 13 }, (_, i) =>
      row(`a${i + 1}`, { wbs: `1.${i + 1}`, parentId: 'p1' }),
    ),
    summary('p2', '2'),
    ...Array.from({ length: 13 }, (_, i) =>
      row(`b${i + 1}`, { wbs: `2.${i + 1}`, parentId: 'p2' }),
    ),
  ];
  const pulsed = () => screen.getByTestId('pulse-stub').getAttribute('data-trigger');

  beforeEach(() => {
    act(() => setFeatureFlag('shell_v2', true));
    mockTasks = plan();
    mockLinks = [];
    engine.scales = scales;
  });
  afterEach(() => {
    act(() => setFeatureFlag('shell_v2', false));
    engine.scales = null;
  });

  it.each(['a13', 'b13'])('reveals %s past the cap, in an open or a closed phase', async (id) => {
    renderSchedule([`/#task-${id}`]);
    expect(await screen.findByText(id)).toBeInTheDocument();
    await waitFor(() => expect(pulsed()).toBe(id));
    // The cap still hides the rows nobody linked to.
    expect(screen.queryByText(id.replace('13', '12'))).toBeNull();
  });

  it('keeps the row once the store scroll target has been spent', async () => {
    renderSchedule(['/#task-a13']);
    await screen.findByText('a13');
    act(() => useScheduleStore.getState().scrollToTask(null));
    expect(screen.getByText('a13')).toBeInTheDocument();
  });

  it('waits for the render that carries the scale the canvas is on', async () => {
    const zoomed = { ...scales, pxPerMs: 2e-7 };
    let emit: ((e: { scales: unknown }) => void) | undefined;
    (fakeEngine.on as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
      (evt: string, cb: (e: { scales: unknown }) => void) => {
        if (evt === 'scales-change') {
          emit = cb;
          engine.scales = zoomed; // zoomed after the view read the old scale
        }
        return vi.fn();
      },
    );
    renderSchedule(['/#task-a13']);
    await screen.findByText('a13');
    expect(pulsed()).toBe('');
    act(() => emit?.({ scales: zoomed }));
    await waitFor(() => expect(pulsed()).toBe('a13'));
    expect(fakeEngine.scrollToDate).toHaveBeenLastCalledWith('2026-03-02', 'instant');
  });

  it('is not held up by a scale the engine rebuilt at the same zoom', async () => {
    (fakeEngine.on as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
      () => {
        engine.scales = { ...scales }; // setTasks does this without an event
        return vi.fn();
      },
    );
    renderSchedule(['/#task-a13']);
    await waitFor(() => expect(pulsed()).toBe('a13'));
  });

  it('is not pulled off the linked dates by the opening frame', async () => {
    const setPxPerDay = vi.fn();
    Object.assign(fakeEngine, { setPxPerDay });
    // jsdom has no layout; the frame only runs on a canvas that can scroll.
    const width = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(5000);
    renderSchedule(['/#task-a13']);
    await waitFor(() => expect(pulsed()).toBe('a13'));
    await waitFor(() => expect(setPxPerDay).toHaveBeenCalled());
    // The frame scrolls two animation frames later.
    await act(async () => {
      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
    });
    expect(fakeEngine.scrollToDate.mock.calls).toEqual([['2026-03-02', 'instant']]);
    width.mockRestore();
    Reflect.deleteProperty(fakeEngine, 'setPxPerDay');
  });

  it('keeps the hash in the URL on arrival', async () => {
    const At = () => <p data-testid="at-hash">{useLocation().hash}</p>;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/#task-a13']}>
          <ScheduleView />
          <At />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(pulsed()).toBe('a13'));
    expect(screen.getByTestId('at-hash')).toHaveTextContent('#task-a13');
  });

  it('leaves a phase the user collapses afterwards closed', async () => {
    renderSchedule(['/#task-b13']);
    await screen.findByText('b13');
    act(() => useWbsStore.getState().toggle('p2'));
    await waitFor(() => expect(screen.queryByText('b13')).toBeNull());
    expect(useWbsStore.getState().expandedIds.has('p2')).toBe(false);
  });

  it('opens the phase again when a later load resets the opening state', async () => {
    const view = renderSchedule(['/#task-b13']);
    await screen.findByText('b13');
    mockTasks = [...plan(), row('c1', { wbs: '3', parentId: null })];
    act(() => useWbsStore.getState().expand([])); // re-render with the new rows
    expect(await screen.findByText('c1')).toBeInTheDocument();
    expect(screen.getByText('b13')).toBeInTheDocument();
    view.unmount();
  });
});

describe.each([false, true])('ScheduleView — the opening zoom, shell v2 %s', (v2) => {
  const KEY = 'trueppm.schedule.layout.test-user-1.project-1';
  const storedZoom = () =>
    Object.keys(window.localStorage)
      .filter((k) => k.startsWith('trueppm.schedule.layout.'))
      .map((k) => JSON.parse(window.localStorage.getItem(k)!) as { pxPerDay?: number })
      .find((layout) => layout.pxPerDay !== undefined)?.pxPerDay;

  afterEach(() => {
    act(() => setFeatureFlag('shell_v2', false));
    Object.assign(fakeEngine, { scales: null });
    for (const k of ['pxPerDay', 'setPxPerDay']) Reflect.deleteProperty(fakeEngine, k);
    window.localStorage.removeItem(KEY);
  });

  it('is not stored as the reader’s choice', async () => {
    act(() => setFeatureFlag('shell_v2', v2));
    window.localStorage.removeItem(KEY);
    act(() => useScheduleStore.getState().setPxPerDay(3));
    // As the real engine does, report each zoom to the store synchronously.
    const zoom = (px: number) => {
      Object.assign(fakeEngine, { pxPerDay: px });
      useScheduleStore.getState().setPxPerDay(px);
    };
    const setPxPerDay = vi.fn(zoom);
    Object.assign(fakeEngine, {
      pxPerDay: 3,
      setPxPerDay,
      scales: { start: new Date('2026-01-01T00:00:00Z'), pxPerMs: 1e-7 },
    });
    fakeEngine.fitToProject.mockImplementation(() => zoom(2));
    // jsdom has no layout; the frame only runs on a canvas that can scroll.
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(5000);

    renderSchedule();
    await waitFor(() => expect(setPxPerDay).toHaveBeenCalled());
    await act(async () => {
      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
    });
    expect(useScheduleStore.getState().pxPerDay).not.toBe(3);
    expect(storedZoom()).toBeUndefined();

    // The same wiring does store a zoom the reader makes afterwards.
    act(() => useScheduleStore.getState().setPxPerDay(11));
    expect(storedZoom()).toBe(11);
  });

  // Starting at the default zoom, the seed changes nothing, so the same pass goes on to
  // fit the project: that zoom must not be stored either.
  it.runIf(!v2)('does not store the fit-to-project zoom', async () => {
    window.localStorage.removeItem(KEY);
    act(() => useScheduleStore.getState().setPxPerDay(12));
    const zoom = (px: number) => {
      Object.assign(fakeEngine, { pxPerDay: px });
      useScheduleStore.getState().setPxPerDay(px);
    };
    Object.assign(fakeEngine, {
      pxPerDay: 12,
      setPxPerDay: vi.fn(zoom),
      scales: { start: new Date('2026-01-01T00:00:00Z'), pxPerMs: 1e-7 },
    });
    fakeEngine.fitToProject.mockClear();
    fakeEngine.fitToProject.mockImplementation(() => zoom(2));
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(5000);

    renderSchedule();
    await waitFor(() => expect(fakeEngine.fitToProject).toHaveBeenCalled());
    expect(useScheduleStore.getState().pxPerDay).toBe(2);
    expect(storedZoom()).toBeUndefined();
  });
});

describe('ScheduleView — ?task deep-link', () => {
  it('opens the drawer for the linked task on arrival', async () => {
    renderSchedule(['/?task=t2']);
    await waitFor(() => {
      expect(useScheduleStore.getState().selectedTaskId).toBe('t2');
    });
    expect(
      screen.getByRole('dialog', { name: 'Task drawer Discovery & Design' }),
    ).toBeInTheDocument();
  });

  it('scrolls to the task on a second arrival, when it is still the selection (#3896)', async () => {
    // Opened from the program schedule, Back, opened again: the store kept the selection.
    const scrollToTask = vi.fn();
    const realScrollToTask = useScheduleStore.getState().scrollToTask;
    onTestFinished(() => useScheduleStore.setState({ scrollToTask: realScrollToTask }));
    useScheduleStore.setState({ selectedTaskId: 't2', scrollToTask });
    renderSchedule(['/?task=t2']);
    await screen.findByRole('dialog', { name: 'Task drawer Discovery & Design' });
    expect(scrollToTask).toHaveBeenCalledWith('t2');
  });

  it('does not scroll the list when the selection was made in this view', async () => {
    const scrollToTask = vi.fn();
    const realScrollToTask = useScheduleStore.getState().scrollToTask;
    onTestFinished(() => useScheduleStore.setState({ scrollToTask: realScrollToTask }));
    useScheduleStore.setState({ scrollToTask });
    renderSchedule();
    await screen.findByTestId('canvas-timeline');
    act(() => useScheduleStore.getState().setSelectedTaskId('t2'));
    await screen.findByRole('dialog', { name: 'Task drawer Discovery & Design' });
    expect(scrollToTask).not.toHaveBeenCalledWith('t2');
  });

  it('keeps the list where the link scrolled it when the canvas scrolls sideways (#3896)', async () => {
    renderSchedule();
    const canvas = await screen.findByTestId('schedule-canvas-scroll');
    const list = screen.getByTestId('task-list-panel');
    // The opening move to today, dispatched before the list's own scroll event.
    list.scrollTop = 317;
    canvas.scrollLeft = 500;
    fireEvent.scroll(canvas);
    expect(list.scrollTop).toBe(317);
    expect(canvas.scrollTop).toBe(317);
    fireEvent.scroll(canvas);
    // A vertical canvas scroll still moves the list, including back to the top.
    canvas.scrollTop = 100;
    fireEvent.scroll(canvas);
    expect(list.scrollTop).toBe(100);
    canvas.scrollTop = 0;
    fireEvent.scroll(canvas);
    expect(list.scrollTop).toBe(0);
  });

  it('moves the chart with a list that mounted after a cold load (#3896)', () => {
    mockIsLoading = true;
    const { rerenderSchedule } = renderSchedule();
    expect(screen.queryByTestId('task-list-panel')).toBeNull();
    mockIsLoading = false;
    rerenderSchedule();
    const canvas = screen.getByTestId('schedule-canvas-scroll');
    const list = screen.getByTestId('task-list-panel');
    list.scrollTop = 317;
    fireEvent.scroll(list);
    expect(canvas.scrollTop).toBe(317);
  });

  it.each([
    ['a reload', (on: boolean) => void (mockIsLoading = on)],
    ['a load error', (on: boolean) => void (mockError = on ? new Error('boom') : null)],
  ])('puts a new list and chart in step after %s (#3896)', (_reason, unmount) => {
    const { rerenderSchedule } = renderSchedule();
    const before = screen.getByTestId('schedule-canvas-scroll');
    before.scrollTop = 200;
    fireEvent.scroll(before);
    expect(screen.getByTestId('task-list-panel').scrollTop).toBe(200);
    unmount(true);
    rerenderSchedule();
    expect(screen.queryByTestId('task-list-panel')).toBeNull();
    unmount(false);
    rerenderSchedule();
    const canvas = screen.getByTestId('schedule-canvas-scroll');
    const list = screen.getByTestId('task-list-panel');
    // The opening move to today, dispatched before the list's own scroll event.
    list.scrollTop = 317;
    canvas.scrollLeft = 500;
    fireEvent.scroll(canvas);
    expect([list.scrollTop, canvas.scrollTop]).toEqual([317, 317]);
    list.scrollTop = 90;
    fireEvent.scroll(list);
    expect(canvas.scrollTop).toBe(90);
  });

  describe('to a task in a folded phase (shell v2, #3896)', () => {
    const day = (offset: number) =>
      new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const row = (over: Partial<Task>): Task => ({
      ...FIXTURE_TASKS.find((t) => t.id === 't2')!,
      ...over,
    });
    const PHASES = [
      row({ id: 'now', wbs: '1', name: 'Now', parentId: null, isSummary: true }),
      row({ id: 'now1', wbs: '1.1', name: 'Now child', parentId: 'now' }),
      row({ id: 'later', wbs: '2', name: 'Later', parentId: null, isSummary: true }),
      row({ id: 'later1', wbs: '2.1', name: 'Later child', parentId: 'later' }),
    ].map((t) =>
      t.id.startsWith('now')
        ? { ...t, start: day(-5), finish: day(5) }
        : { ...t, start: day(30), finish: day(40) },
    );
    const scrollToTask = vi.fn<(id: string | null) => void>();

    beforeEach(() => {
      act(() => setFeatureFlag('shell_v2', true));
      mockTasks = PHASES;
      mockLinks = [];
      scrollToTask.mockClear();
      const realScrollToTask = useScheduleStore.getState().scrollToTask;
      useScheduleStore.setState({ scrollToTask });
      onTestFinished(() =>
        act(() => {
          setFeatureFlag('shell_v2', false);
          useScheduleStore.setState({ scrollToTask: realScrollToTask });
        }),
      );
    });
    const list = () => within(screen.getByTestId('task-list-panel'));

    it('starts with only the current phase open', () => {
      renderSchedule();
      expect(list().getByText('Now child')).toBeInTheDocument();
      expect(list().queryByText('Later child')).toBeNull();
    });

    it.each([
      ['a fresh link', null],
      ['a link to the task that is still selected', 'later1'],
    ])('opens the phase for %s, on a cold load', (_name, selectedTaskId) => {
      useScheduleStore.setState({ selectedTaskId });
      mockIsLoading = true;
      mockTasks = null;
      const { rerenderSchedule } = renderSchedule(['/?task=later1']);
      expect(scrollToTask).not.toHaveBeenCalled();
      mockIsLoading = false;
      mockTasks = PHASES;
      rerenderSchedule();
      expect(list().getByText('Later child')).toBeInTheDocument();
      expect(list().getByText('Now child')).toBeInTheDocument();
      expect(scrollToTask).toHaveBeenCalledExactlyOnceWith('later1');
      // Once per arrival: a refetch does not reopen a phase folded since.
      act(() => useWbsStore.getState().toggle('later'));
      mockTasks = [...PHASES];
      rerenderSchedule();
      expect(list().queryByText('Later child')).toBeNull();
      expect(scrollToTask).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a fresh link', null],
      ['a link to the task that is still selected', 'later13'],
    ])('shows a task past the ten-row cap of that phase for %s', (_name, selectedTaskId) => {
      useScheduleStore.setState({ selectedTaskId });
      const later = PHASES.find((t) => t.id === 'later1')!;
      mockTasks = [
        ...PHASES.filter((t) => t.id !== 'later1'),
        ...Array.from({ length: 13 }, (_, i) => ({
          ...later,
          id: `later${i + 1}`,
          wbs: `2.${i + 1}`,
          name: `Later child ${i + 1}`,
        })),
      ];
      panelRenders.length = 0;
      renderSchedule(['/?task=later13']);
      expect(list().getByText('Later child 13')).toBeInTheDocument();
      // From the first render of the open phase: the list scrolls once, in that render,
      // and gives up on a row it does not have yet.
      const opened = panelRenders.filter((ids) => ids.includes('later1'));
      expect(opened.length).toBeGreaterThan(0);
      expect(opened.filter((ids) => !ids.includes('later13'))).toEqual([]);
      expect(list().queryByText('Later child 12')).toBeNull();
    });

    it.each([
      ['fresh', null],
      ['still selected', 'gone'],
    ])('leaves the outline alone for a deleted task (%s)', (_name, selectedTaskId) => {
      useScheduleStore.setState({ selectedTaskId });
      const { rerenderSchedule } = renderSchedule(['/?task=gone']);
      mockTasks = [...PHASES];
      rerenderSchedule();
      expect(list().queryByText('Later child')).toBeNull();
      expect(scrollToTask.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('scrolls once for a task a filter hides', () => {
      const { rerenderSchedule } = renderSchedule(['/?task=later1&ms=1']);
      mockTasks = [...PHASES];
      rerenderSchedule();
      expect(list().queryByText('Later child')).toBeNull();
      expect(scrollToTask).toHaveBeenCalledExactlyOnceWith('later1');
    });
  });

  it('keeps the drawer closed on a slim bootstrap row and opens it once the full row lands (#3382)', async () => {
    // A cold deep link: the slim bootstrap paints first (`allTasks` is non-empty, so
    // the consume effect selects t2), but the drawer must not seed its draft from a
    // row without `notes`. Its slot shows the loading status; the selection is kept.
    mockIsSlim = true;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/?task=t2']}>
          <ScheduleView />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(tree());
    await waitFor(() => {
      expect(useScheduleStore.getState().selectedTaskId).toBe('t2');
    });
    expect(screen.queryByRole('dialog', { name: 'Task drawer Discovery & Design' })).toBeNull();
    expect(screen.getByRole('complementary', { name: 'Task detail' })).toHaveTextContent(
      'Loading task…',
    );

    // The full rows land: same selection, the drawer opens on the full row.
    mockIsSlim = false;
    view.rerender(tree());
    await waitFor(() => {
      expect(
        screen.getByRole('dialog', { name: 'Task drawer Discovery & Design' }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByRole('complementary', { name: 'Task detail' })).toBeNull();
    expect(useScheduleStore.getState().selectedTaskId).toBe('t2');
  });

  it('offers no row edit affordance while the rows are slim, and restores it on full rows (#3382)', () => {
    // A slim row carries no `canEdit`, so without the `!isSlim` gate the resolver
    // falls through to the ROLE and a Member is shown a menu the server may refuse.
    mockRole = ROLE_MEMBER;
    mockIsSlim = true;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ScheduleView />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(tree());
    expect(screen.getByTestId('canvas-timeline')).toHaveAttribute('data-editable-rows', '');

    mockIsSlim = false;
    view.rerender(tree());
    expect(screen.getByTestId('canvas-timeline').getAttribute('data-editable-rows')).not.toBe('');
  });

  it('says the links are loading, then that they failed with a retry, over the bars (#3382)', () => {
    mockLinksStatus = 'loading';
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ScheduleView />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(tree());
    expect(screen.getByTestId('canvas-timeline')).toBeInTheDocument();
    expect(screen.getByTestId('schedule-loading-notice')).toHaveTextContent('Loading dependencies');

    mockLinksStatus = 'error';
    view.rerender(tree());
    expect(screen.getByTestId('canvas-timeline')).toBeInTheDocument();
    const failed = screen.getByTestId('schedule-links-error');
    expect(failed).toHaveTextContent('Tasks are shown without links');
    fireEvent.click(failed.querySelector('button')!);
    expect(retryLinksMock).toHaveBeenCalled();
  });

  it('ignores a ?task id that does not exist', async () => {
    renderSchedule(['/?task=does-not-exist']);
    // Give the consume effect a chance to run against the loaded task tree.
    await screen.findByTestId('canvas-timeline');
    await waitFor(() => {
      expect(useScheduleStore.getState().selectedTaskId).toBeNull();
    });
  });
});

describe('ScheduleView — keyboard bindings', () => {
  it('escape clears hover, selection and the engine chain', () => {
    renderSchedule();
    act(() => {
      useScheduleStore.getState().setSelectedTaskId('t3');
    });
    act(() => {
      capturedKeyBindings['escape']?.(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useScheduleStore.getState().selectedTaskId).toBeNull();
    expect(fakeEngine.setHoverChain).toHaveBeenCalledWith(null);
    expect(fakeEngine.selectTask).toHaveBeenCalledWith(null);
  });

  it('mod+= increases px-per-day (zoom in)', () => {
    renderSchedule();
    const before = useScheduleStore.getState().pxPerDay;
    const preventDefault = vi.fn();
    const e = { preventDefault } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+=']?.(e));
    expect(preventDefault).toHaveBeenCalled();
    expect(useScheduleStore.getState().pxPerDay).toBeGreaterThan(before);
  });

  it('mod+- decreases px-per-day (zoom out)', () => {
    renderSchedule();
    const before = useScheduleStore.getState().pxPerDay;
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+-']?.(e));
    expect(useScheduleStore.getState().pxPerDay).toBeLessThan(before);
  });

  it('mod+0 fits the project via the engine', () => {
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+0']?.(e));
    expect(fakeEngine.fitToProject).toHaveBeenCalled();
  });

  it('mod+m opens the milestone form for a member', () => {
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+m']?.(e));
    expect(screen.getByRole('dialog', { name: 'Milestone form' })).toBeInTheDocument();
  });

  it('mod+m is a no-op for a read-only viewer', () => {
    mockRole = ROLE_VIEWER;
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+m']?.(e));
    expect(screen.queryByRole('dialog', { name: 'Milestone form' })).toBeNull();
  });
});

describe('ScheduleView — action toast renderer', () => {
  it('renders a message + Undo action and fires + clears it on click', async () => {
    const user = userEvent.setup();
    renderSchedule();
    const onClick = vi.fn();
    act(() => {
      useScheduleStore.getState().setScheduleActionToast({
        message: 'Deleted “Alpha”',
        action: { label: 'Undo', onClick },
      });
    });
    const status = getScheduleStatus();
    expect(status).toHaveTextContent('Deleted “Alpha”');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    // The handler didn't replace the toast, so the renderer clears it.
    expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
  });

  it('dismisses the action toast on Escape', async () => {
    renderSchedule();
    act(() => {
      useScheduleStore.getState().setScheduleActionToast({ message: 'Saved' });
    });
    expect(getScheduleStatus()).toHaveTextContent('Saved');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await waitFor(() => {
      expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
    });
  });
});

describe('ScheduleView — transient status surfaces', () => {
  it('shows the offline alert while a drag is in the error phase', () => {
    renderSchedule();
    act(() => {
      useDragStore.setState({ phase: 'error' });
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/offline — change not saved/i);
  });

  it('shows the schedule error toast from the store', () => {
    renderSchedule();
    act(() => {
      useScheduleStore.getState().setScheduleError('Progress must be anchored first.');
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Progress must be anchored first.');
  });

  it('shows the export "preparing" status while exporting', () => {
    mockIsExporting = true;
    renderSchedule();
    expect(getScheduleStatus()).toHaveTextContent(/preparing your export/i);
  });

  it('shows the export error alert when export fails', () => {
    mockExportError = 'Export failed.';
    renderSchedule();
    expect(screen.getByRole('alert')).toHaveTextContent('Export failed.');
  });
});

describe('ScheduleView — PanelSplitter (keyboard + pointer resize)', () => {
  it('nudges the task-list width right by 16px on ArrowRight', () => {
    window.localStorage.clear();
    renderSchedule();
    const sep = screen.getByRole('separator', { name: 'Resize item list panel' });
    const before = Number(sep.getAttribute('aria-valuenow'));
    fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(before + 16);
  });

  it('nudges the task-list width left by 16px on ArrowLeft', () => {
    window.localStorage.clear();
    renderSchedule();
    const sep = screen.getByRole('separator', { name: 'Resize item list panel' });
    const before = Number(sep.getAttribute('aria-valuenow'));
    fireEvent.keyDown(sep, { key: 'ArrowLeft' });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(before - 16);
  });

  it('jumps to the min width on Home and the max width on End', () => {
    window.localStorage.clear();
    renderSchedule();
    const sep = screen.getByRole('separator', { name: 'Resize item list panel' });
    fireEvent.keyDown(sep, { key: 'End' });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(600);
    fireEvent.keyDown(sep, { key: 'Home' });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(120);
  });

  it('ignores non-resize keys (no width change)', () => {
    window.localStorage.clear();
    renderSchedule();
    const sep = screen.getByRole('separator', { name: 'Resize item list panel' });
    const before = sep.getAttribute('aria-valuenow');
    fireEvent.keyDown(sep, { key: 'a' });
    expect(sep.getAttribute('aria-valuenow')).toBe(before);
  });

  it('resizes via a pointer drag (down → move updates aria-valuenow)', () => {
    window.localStorage.clear();
    renderSchedule();
    const sep = screen.getByRole('separator', { name: 'Resize item list panel' });
    sep.setPointerCapture = vi.fn();
    const before = Number(sep.getAttribute('aria-valuenow'));
    fireEvent.pointerDown(sep, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(sep, { clientX: 140 });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(before + 40);
    fireEvent.pointerUp(sep);
    // After pointer-up the drag origin is cleared — a stray move does nothing.
    fireEvent.pointerMove(sep, { clientX: 300 });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(before + 40);
  });

  // #2960: before this the POINTER path was unbounded — only the keyboard
  // clamped. On the Grid a runaway drag merely looked untidy beside five data
  // columns; on the Timeline the outline is the only thing left of the bar
  // track, so it pushes the entire surface off the viewport with nothing to
  // grab. Both cases below fail against origin/main.
  it('clamps a runaway pointer drag at both ends', () => {
    window.localStorage.clear();
    renderSchedule();
    const sep = screen.getByRole('separator', { name: 'Resize item list panel' });
    sep.setPointerCapture = vi.fn();

    fireEvent.pointerDown(sep, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(sep, { clientX: 10_000 });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(600);
    fireEvent.pointerMove(sep, { clientX: -10_000 });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(120);
    fireEvent.pointerUp(sep);
  });

  it('announces the bound it actually enforces', () => {
    // jsdom measures the container as 0, which `maxTaskWidthFor` reads as
    // "not laid out yet" and answers with the absolute ceiling rather than
    // collapsing the column — so the announced max is 600 here, and tracks the
    // narrower bar-track floor in a real viewport.
    window.localStorage.clear();
    renderSchedule();
    const sep = screen.getByRole('separator', { name: 'Resize item list panel' });
    expect(sep).toHaveAttribute('aria-valuemax', '600');
    expect(sep).toHaveAttribute('aria-valuemin', '120');
  });
});

describe('the outline predicate and the overlay offset (#2960)', () => {
  // The legend, the unscheduled gutter and the milestone pulse are positioned by
  // adding this number to their left edge. Before #2960 it was
  // `viewMode === 'timeline' ? 0 : …` because Timeline genuinely had no outline
  // panel. Now ONE predicate answers "is a panel on screen at all?" and feeds
  // both the render guard and this offset — the two disagreeing is invisible,
  // because it parks the legend in the middle of the surface with nothing
  // looking broken, and no e2e that measures the OUTLINE's box can see it.
  it('offsets by the outline when one is rendered, and by nothing when none is', () => {
    expect(schedulePanelWidth(true, 268)).toBe(268);
    expect(schedulePanelWidth(true, 600)).toBe(600);
    expect(schedulePanelWidth(false, 268)).toBe(0);
  });

  it('renders no outline on mobile, nor on an AGILE project with nothing scheduled', () => {
    // Mobile returns the dedicated MobileSchedule surface (#1670) — no panel.
    expect(scheduleOutlineRendered(true, 12, 'HYBRID')).toBe(false);
    // An AGILE project with no schedule gets the methodology card full-width: a
    // live draft row beside it would invite the author to fill in a form the
    // card just said is not part of their workflow.
    expect(scheduleOutlineRendered(false, 0, 'AGILE')).toBe(false);
    // Everything else keeps its outline — including an EMPTY non-agile project,
    // whose blank-canvas state is a live draft row plus the fill options (#2733).
    expect(scheduleOutlineRendered(false, 0, 'HYBRID')).toBe(true);
    expect(scheduleOutlineRendered(false, 12, 'AGILE')).toBe(true);
  });
});

describe('ScheduleView — ?cp filter drops non-critical dependency arrows', () => {
  it('passes only the critical links to the canvas when cp=1 is set', async () => {
    renderSchedule(['/?cp=1']);
    // FIXTURE_LINKS has 2 critical links (l1, l4); the other 3 are dropped.
    await waitFor(() => {
      expect(screen.getByTestId('canvas-timeline')).toHaveTextContent('canvas:7:2');
    });
  });
});

describe('ScheduleView — mod+alt+p phase authoring binding (#2955)', () => {
  it('creates the first TASK and then wraps it, so no empty phase can be left behind', () => {
    renderSchedule();
    const preventDefault = vi.fn();
    const e = { preventDefault } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+alt+p']?.(e));
    expect(preventDefault).toHaveBeenCalled();
    // The create is a plain task — the container comes from `tasks/group/`, which is
    // what makes it a *declared* container (#2950) and one undo step (#2974).
    expect(createTaskMutate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'New item' }),
      expect.anything(),
    );
    expect(groupTasksMutate).toHaveBeenCalledWith(
      expect.objectContaining({ taskIds: ['new-task-1'], name: 'Untitled phase' }),
      expect.anything(),
    );
  });

  it('adopts the FOCUSED leaf as the container, in ONE batch call (#2951)', () => {
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t2'));
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+alt+p']?.(e));

    // One call, one op — the whole claim of the issue. A `create` naming the focused row
    // as parent is all it takes: the server declares that parent a container on the same
    // write (#3036), so no empty container exists at any point and there is no second
    // round trip in which the wrap could fail.
    expect(bulkCreateMutate).toHaveBeenCalledTimes(1);
    const ops = bulkCreateMutate.mock.calls[0][0] as {
      op: string;
      id: string;
      data: Record<string, unknown>;
    }[];
    expect(ops).toHaveLength(1);
    expect(ops[0].op).toBe('create');
    expect(ops[0].data).toMatchObject({ parent_id: 't2', duration: 1 });
    // The client mints the id (ADR-0772), which is what lets the caret move to the child
    // without waiting for the row to come back.
    expect(ops[0].id).toEqual(expect.any(String));

    // The old two-call path must NOT also run — that would be two undo steps and a
    // window in which an empty container exists, which is what this replaces.
    expect(createTaskMutate).not.toHaveBeenCalled();
    expect(groupTasksMutate).not.toHaveBeenCalled();
  });

  it('falls back to create-then-wrap when NOTHING is focused (#2951)', () => {
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+alt+p']?.(e));
    // No row to adopt, so the gesture still means "make a new phase here" — the
    // pre-existing behavior, unchanged.
    expect(bulkCreateMutate).not.toHaveBeenCalled();
    expect(createTaskMutate).toHaveBeenCalled();
  });

  it('does not adopt a row that is ALREADY a container (#2951)', () => {
    // A summary has no transition to make; adopting it would be a plain "add a child",
    // which Enter already does. Asserted because the predicate is the whole gesture: a
    // wrong one silently turns ⌘⌥P into a second insert key.
    mockTasks = [{ ...FIXTURE_TASKS[0], id: 'sum-1', name: 'Already a phase', isSummary: true }];
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('sum-1'));
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+alt+p']?.(e));
    expect(bulkCreateMutate).not.toHaveBeenCalled();
    expect(createTaskMutate).toHaveBeenCalled();
  });

  it('treats an EMPTY 207 as a failure rather than reporting a phase (#2951)', () => {
    // The batch answers 207 with per-row rejections, so "the request succeeded and
    // nothing was applied" is a real outcome. Reporting a phase here would be rule 301's
    // failure with the worst payload: a confident, wrong account of the user's plan.
    nextBulkCreateApplies = false;
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t2'));
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+alt+p']?.(e));
    expect(bulkCreateMutate).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Couldn't add a task under/)).toBeInTheDocument();
    nextBulkCreateApplies = true;
  });

  it('no longer claims ⌘P, which is the browser’s Print (ADR-0627)', () => {
    renderSchedule();
    expect(capturedKeyBindings['mod+p']).toBeUndefined();
  });

  it('keeps the task and explains itself when the create lands but the wrap does not', () => {
    // The branch the create-then-group inversion exists for. A failed wrap leaves an
    // ordinary task — benign — but only if the user is told, and only if the caret goes
    // to the row that actually exists rather than to a container that does not.
    nextGroupingError = new TaskGroupingRefused({ code: 'selection_too_large', detail: 'x' });
    renderSchedule();
    act(() =>
      capturedKeyBindings['mod+alt+p']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    expect(createTaskMutate).toHaveBeenCalled();
    expect(useScheduleStore.getState().scheduleActionToast?.message).toContain(
      'too many rows to wrap',
    );
    expect(capturedBuildMode!.focus.state.rowId).toBe('new-task-1');
  });

  it('is a no-op for a read-only viewer', () => {
    mockRole = ROLE_VIEWER;
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['mod+alt+p']?.(e));
    expect(createTaskMutate).not.toHaveBeenCalled();
    expect(groupTasksMutate).not.toHaveBeenCalled();
  });
});

describe('ScheduleView — phase-in-waiting after #2955', () => {
  it('reads a DECLARED container with no work in it as a phase-in-waiting', () => {
    // `+ Phase` no longer writes the client-side marker — it creates the phase *with*
    // its first task, so there is never a moment of waiting — which would have left the
    // ghost affordance unreachable. The state is still real and now arrives as a server
    // fact: delete the last task out of a grouped phase and `structure_role` stays
    // `container` (`auto_container: false`, #2950) rather than demoting back to work.
    mockTasks = [
      {
        ...FIXTURE_TASKS[0],
        id: 'emptied-phase',
        name: 'Emptied phase',
        wbs: '9',
        parentId: null,
        isSummary: false,
        isPhase: false,
        structureRole: 'container',
      },
    ];
    renderSchedule();
    expect(screen.getByTestId('task-list-panel')).toHaveAttribute(
      'data-phase-in-waiting',
      'emptied-phase',
    );
  });

  it('does not read ordinary work as one', () => {
    mockTasks = [
      {
        ...FIXTURE_TASKS[0],
        id: 'plain',
        name: 'Plain',
        wbs: '9',
        parentId: null,
        structureRole: 'work',
      },
    ];
    renderSchedule();
    expect(screen.getByTestId('task-list-panel')).toHaveAttribute('data-phase-in-waiting', '');
  });
});

describe('ScheduleView — the phase-in-waiting cleanup waits for an answer (#3213)', () => {
  const KEY = 'trueppm.schedule.phaseInWaiting.project-1';

  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  it('keeps the persisted set while the tasks query has not answered', () => {
    // The regression: `allTasks` is `rawTasks ?? []`, so "not loaded yet" and "loaded,
    // and empty" arrive at the cleanup effect as the same value. The effect runs on the
    // first commit — before the query settles — finds no task for the remembered id,
    // and deletes it. The persist effect then writes the emptied set back to
    // sessionStorage, which is what makes the loss permanent: the re-run once tasks
    // arrive sees `size === 0` and returns early, so nothing restores it.
    window.sessionStorage.setItem(KEY, JSON.stringify(['remembered-phase']));
    mockTasks = null;
    mockIsLoading = true;

    renderSchedule();

    // Prove the component actually mounted and ran its effects. Without this the
    // assertion below is vacuous: a ScheduleView that threw, or never rendered,
    // would leave the seeded value untouched and pass for the wrong reason.
    expect(screen.getByLabelText('Loading Schedule')).toBeInTheDocument();

    expect(JSON.parse(window.sessionStorage.getItem(KEY) ?? 'null')).toEqual(['remembered-phase']);
  });

  it('still prunes an id once the answer arrives and the task is genuinely gone', () => {
    // The other half of the guard: it must delay the cleanup, not disable it. An empty
    // array from a query that HAS answered is a real answer, and a remembered id with
    // no task behind it is exactly what this effect exists to drop.
    window.sessionStorage.setItem(KEY, JSON.stringify(['deleted-phase']));
    mockTasks = [];
    mockIsLoading = false;

    renderSchedule();

    expect(JSON.parse(window.sessionStorage.getItem(KEY) ?? 'null')).toEqual([]);
  });

  it('surfaces a remembered id to the outline once the tasks arrive', () => {
    window.sessionStorage.setItem(KEY, JSON.stringify(['remembered-phase']));
    mockTasks = [
      {
        ...FIXTURE_TASKS[0],
        id: 'remembered-phase',
        name: 'Regulatory approvals',
        wbs: '9',
        parentId: null,
        isSummary: false,
        isPhase: false,
        structureRole: 'work',
      },
    ];
    mockIsLoading = false;

    renderSchedule();

    expect(screen.getByTestId('task-list-panel')).toHaveAttribute(
      'data-phase-in-waiting',
      'remembered-phase',
    );
  });
});

describe('ScheduleView — Group / Ungroup keybindings (#2955)', () => {
  it('registers neither chord outside build mode — the selection they act on only exists there', () => {
    mockMobile = true;
    renderSchedule();
    expect(capturedKeyBindings['mod+alt+g']).toBeUndefined();
    expect(capturedKeyBindings['mod+shift+alt+g']).toBeUndefined();
  });

  it('⌥⌘G sends the multi-row selection in visible order', () => {
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() => capturedBuildMode!.focus.selectIds(['t3', 't1']));
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    expect(groupTasksMutate).toHaveBeenCalledTimes(1);
    const [vars] = groupTasksMutate.mock.calls[0] as [{ taskIds: string[]; name?: string | null }];
    // Visible order, not Set insertion order — the server's majority-parent tie-break
    // is defined on request order.
    expect(vars.taskIds).toEqual(['t1', 't3']);
    // No name: the design names the phase LAST.
    expect(vars.name).toBeUndefined();
  });

  it('⌥⌘G falls back to the focused row — wrapping one row is a legal group', () => {
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t2'));
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    expect(groupTasksMutate).toHaveBeenCalledTimes(1);
    expect((groupTasksMutate.mock.calls[0] as [{ taskIds: string[] }])[0].taskIds).toEqual(['t2']);
  });

  it('⌥⌘G STATES its refusal with nothing selected rather than doing nothing (rule 311)', () => {
    renderSchedule();
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    expect(groupTasksMutate).not.toHaveBeenCalled();
    expect(useScheduleStore.getState().scheduleActionToast?.message).toContain(
      'select the rows you want to wrap',
    );
  });

  it('⌥⇧⌘G refuses on a row that is not a phase, and points at outdent instead', () => {
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t2'));
    act(() =>
      capturedKeyBindings['mod+shift+alt+g']?.({
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent),
    );
    expect(ungroupTasksMutate).not.toHaveBeenCalled();
    expect(useScheduleStore.getState().scheduleActionToast?.message).toContain(
      `${formatChord('alt+ArrowLeft')} to outdent a single row`,
    );
  });

  it('explains the refusal to an EDITOR in Read, and stays silent for a viewer (rule 302)', async () => {
    // The two states rule 302 keeps apart, on the same guard. One key gets the editor
    // back, so the chord explains itself; the viewer was never offered the control, so
    // explaining a refusal to them is noise about a button they cannot see.
    const user = userEvent.setup();
    renderSchedule();
    await toggleAuthorMode(user);
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    expect(groupTasksMutate).not.toHaveBeenCalled();
    // Asserted through the formatter, not a literal: the toast is spelled for the
    // reader's platform (#3028), so a hardcoded glyph would pin the Mac branch and
    // fail everywhere else — which is the defect, not the test.
    expect(useScheduleStore.getState().scheduleActionToast?.message).toContain(
      `press ${formatChord('alt+a')} to author`,
    );
  });

  it('stays silent for a viewer — no offer, so nothing to explain (rule 302)', () => {
    mockRole = ROLE_VIEWER;
    renderSchedule();
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    act(() =>
      capturedKeyBindings['mod+shift+alt+g']?.({
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent),
    );
    expect(groupTasksMutate).not.toHaveBeenCalled();
    expect(ungroupTasksMutate).not.toHaveBeenCalled();
    expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
  });

  it('⌥⇧⌘G dissolves the focused phase and leaves ONE reversible trail entry', () => {
    renderSchedule();
    // `t1` is a summary with children in the fixture, so it resolves as a phase.
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() =>
      capturedKeyBindings['mod+shift+alt+g']?.({
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent),
    );
    expect(ungroupTasksMutate).toHaveBeenCalledTimes(1);
    expect((ungroupTasksMutate.mock.calls[0] as [string])[0]).toBe('t1');
    const entries = useTrailStore.getState().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].text).toContain('is no longer a phase');
    expect(entries[0].operationId).toBe('ungroup-op-1');
  });

  it('speaks the FULL outcome to the live region while the trail keeps the short form', () => {
    // The notice strip is deliberately not a live region, so this channel is the only
    // one a screen-reader user has. Dropping `flattenOutcome` here would silently strip
    // `left_alone` and the warning from it and nothing else would notice.
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() => capturedBuildMode!.focus.selectIds(['t1', 't3']));
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    // The outline's region carries `role="status"` since #3018, so it can be reached
    // directly instead of by scraping every polite region on the screen and hoping the
    // right one comes first in the DOM.
    const spoken = getActLiveRegion().textContent ?? '';
    expect(spoken).toContain('2 items are now a phase.');
    expect(spoken).toContain('roll up from the work inside');
    // …and the trail keeps the scannable one.
    expect(useTrailStore.getState().entries[0].text).toBe('2 items are now a phase.');
  });

  it('says which RULE a refused group hit, rather than a generic failure', () => {
    nextGroupingError = new TaskGroupingRefused({
      code: 'nothing_to_group',
      detail: 'server sentence the client does not use',
    });
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    expect(useScheduleStore.getState().scheduleActionToast?.message).toContain(
      'sits inside another one you selected',
    );
    // A refusal wrote nothing, so it must leave no outcome strip claiming otherwise.
    expect(useTrailStore.getState().entries).toHaveLength(0);
  });

  it('falls back to a plain sentence when the failure is not a stated refusal', () => {
    nextGroupingError = new Error('network');
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
      'Couldn’t group those rows. Nothing changed.',
    );
  });

  it('says the same for a refused ungroup', () => {
    nextGroupingError = new TaskGroupingRefused({
      code: 'container_has_subtasks',
      detail: 'x',
    });
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() =>
      capturedKeyBindings['mod+shift+alt+g']?.({
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent),
    );
    expect(useScheduleStore.getState().scheduleActionToast?.message).toContain('carries subtasks');
    expect(useTrailStore.getState().entries).toHaveLength(0);
  });

  it('a group leaves ONE trail entry carrying the ledger handle, so ⌘Z reverses it whole', () => {
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() => capturedBuildMode!.focus.selectIds(['t1', 't3']));
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    const entries = useTrailStore.getState().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].text).toBe('2 items are now a phase.');
    expect(entries[0].operationId).toBe('group-op-1');
  });
});

/**
 * Insert — the fourth structural act, and the one that announced nothing (#3018).
 *
 * The suite above covered indent, outdent, drag and delete and was green while
 * insert — the most frequent gesture on this surface — routed no sentence and left
 * no trail entry, because `insertSentence` was written and imported by nothing.
 * These cases exist so that a path which creates a row without saying so fails here
 * rather than shipping. All four are asserted individually on purpose: the four
 * gestures land a row in four different places, and a shared assertion would let
 * three of them regress behind the one that still passes.
 */
describe('ScheduleView — insert announces and is recorded (#3018)', () => {
  it('names where an ⏎ sibling landed, to both audiences', () => {
    // `t2` (1.1) is focused, but the create endpoint appends at the END of the
    // parent's children — so the row follows `t6` (1.5), and naming the focused
    // row would be the more flattering claim and a false one. Same rule the
    // toolbar's own statement already follows (#2957).
    renderSchedule();
    act(() => capturedBuildMode!.insertBelow('t2'));
    const sentence = 'New item added below Go-Live, at the same level.';
    // Trail first, then the live region: the trail assertion needs no locator, so
    // when this regresses the failure names the missing record rather than a
    // missing test id.
    const entries = useTrailStore.getState().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].text).toBe(sentence);
    expect(getActLiveRegion()).toHaveTextContent(sentence);
  });

  it('says ABOVE for ⇧⏎ — the half of the act the user cannot infer from the caret', () => {
    // insertAbove composes create + reorder; "below" here would describe the
    // wrong neighbour and be a sentence a user could check and find false.
    renderSchedule();
    act(() => capturedBuildMode!.insertAbove('t2'));
    const sentence = 'New item added above Discovery & Design, at the same level.';
    expect(useTrailStore.getState().entries.map((e) => e.text)).toEqual([sentence]);
    expect(getActLiveRegion()).toHaveTextContent(sentence);
  });

  it('names the new parent for ⌘⏎, not a sibling', () => {
    renderSchedule();
    act(() => capturedBuildMode!.insertChild('t1'));
    const sentence = 'New item added under Alpha Platform Upgrade.';
    expect(useTrailStore.getState().entries.map((e) => e.text)).toEqual([sentence]);
    expect(getActLiveRegion()).toHaveTextContent(sentence);
  });

  it('names the LEVEL for the footer append, which has no anchor row', async () => {
    // The foot of the plan is not inside anything, so there is no neighbour to
    // name — and inventing one from the cursor is the #2957 defect.
    const user = userEvent.setup();
    mockRole = ROLE_MEMBER;
    renderSchedule();
    act(() => {
      useScheduleStore.setState({ selectedTaskId: 't3' });
    });
    await user.click(screen.getByRole('button', { name: 'append-at-end' }));
    const sentence = 'New item added at the end of the plan, at the top level.';
    expect(useTrailStore.getState().entries.map((e) => e.text)).toEqual([sentence]);
    expect(getActLiveRegion()).toHaveTextContent(sentence);
  });

  it('writes nothing when the server refuses the create', () => {
    // The property the four cases above cannot prove on their own: the sentence
    // is bound to SUCCESS, not to the keystroke. A trail entry for a row that was
    // never created is worse than no entry — it is a record that is wrong.
    nextCreateTaskFails = true;
    renderSchedule();
    act(() => capturedBuildMode!.insertBelow('t2'));
    expect(createTaskMutate).toHaveBeenCalled();
    expect(useTrailStore.getState().entries).toHaveLength(0);
    expect(getActLiveRegion()).toHaveTextContent('');
  });

  it('carries the declared role="status" on the region every structural act speaks through', () => {
    renderSchedule();
    expect(getActLiveRegion()).toHaveAttribute('role', 'status');
    expect(getActLiveRegion()).toHaveAttribute('aria-live', 'polite');
  });

  it('tells the user when the create itself failed, rather than failing silently', () => {
    // The complement to the case above: "nothing was recorded" is only correct if the
    // user is told SOMETHING. Without this, reducing `onError` to a no-op keeps the
    // trail assertion green while the create fails in silence.
    nextCreateTaskFails = true;
    renderSchedule();
    act(() => capturedBuildMode!.insertBelow('t2'));
    expect(toastError).toHaveBeenCalledWith("Couldn't add a new task — try again.");
  });

  it('re-announces an identical sentence, which a repeated insert always produces', () => {
    // A live region rewritten with the SAME string is not a mutation and most screen
    // readers stay silent. Repetition is insert's NORMAL usage — the footer's sentence
    // never varies at all — so without this the fix's whole benefit stops at row one.
    const user = userEvent.setup();
    mockRole = ROLE_MEMBER;
    renderSchedule();
    return (async () => {
      await user.click(screen.getByRole('button', { name: 'append-at-end' }));
      const first = getActLiveRegion().textContent;
      await user.click(screen.getByRole('button', { name: 'append-at-end' }));
      const second = getActLiveRegion().textContent;
      // Both say the same thing to a reader…
      expect(first).toContain('New item added at the end of the plan');
      expect(second).toContain('New item added at the end of the plan');
      // …and are different NODES to the accessibility tree, which is what makes the
      // second one audible.
      expect(second).not.toBe(first);
      expect(useTrailStore.getState().entries).toHaveLength(2);
    })();
  });

  it('does not become an undo BARRIER for the reversible act behind it', () => {
    // The regression this exists to stop: `newestUndoableEntry` walks back from the
    // newest entry and STOPS at the first one with no ledger handle. An insert has no
    // ledger row, so recording it naively would kill ⌘Z — and the trail's Undo button
    // with it — for the whole session, from the surface's most frequent gesture.
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    act(() => capturedBuildMode!.focus.selectIds(['t1', 't3']));
    act(() =>
      capturedKeyBindings['mod+alt+g']?.({ preventDefault: vi.fn() } as unknown as KeyboardEvent),
    );
    act(() => capturedBuildMode!.insertBelow('t2'));

    const entries = useTrailStore.getState().entries;
    expect(entries).toHaveLength(2);
    expect(entries[1].blocksUndo).toBe(false);
    // The group behind it is still what ⌘Z would reverse.
    expect(newestUndoableEntry(entries)?.operationId).toBe('group-op-1');
  });

  it('corrects itself out loud when ⇧⏎ created the row but could not place it', () => {
    // "Added above X" is two requests; only the reorder makes it true. A silent
    // failure would leave a spoken claim and a permanent trail entry that are both
    // false — worse than the pre-#3018 silence, not better.
    renderSchedule();
    act(() => capturedBuildMode!.insertAbove('t2'));
    const reorderOpts = reorderTaskMutate.mock.calls[0]?.[1] as
      | { onError?: (e: unknown) => void }
      | undefined;
    expect(reorderOpts?.onError).toBeTypeOf('function');
    act(() => reorderOpts!.onError!(new Error('reorder refused')));

    const texts = useTrailStore.getState().entries.map((e) => e.text);
    expect(texts[0]).toBe('New item added above Discovery & Design, at the same level.');
    expect(texts[1]).toContain('couldn’t place it above Discovery & Design');
    expect(getActLiveRegion()).toHaveTextContent('couldn’t place it above');
    expect(useScheduleStore.getState().scheduleActionToast?.message).toContain('end of that level');
  });
});

/**
 * The two row-creating paths that do NOT go through `createNewTask` (#3018).
 *
 * They are the reason the required-`sentence` argument is a guard and not a proof:
 * it binds that helper's callers, and a direct `createTaskMut.mutate` sits outside
 * it. Both create a structural row, so both say so.
 */
describe('ScheduleView — the creates that bypass createNewTask still announce (#3018)', () => {
  it('announces the ghost "add first item to this phase" affordance', async () => {
    const user = userEvent.setup();
    mockRole = ROLE_MEMBER;
    renderSchedule();
    await user.click(screen.getByRole('button', { name: 'add-phase-first-child' }));
    const sentence = 'New item added under Alpha Platform Upgrade.';
    expect(useTrailStore.getState().entries.map((e) => e.text)).toEqual([sentence]);
    expect(getActLiveRegion()).toHaveTextContent(sentence);
  });

  it('announces the blank-project draft row, the one screen with no other act', async () => {
    const user = userEvent.setup();
    mockTasks = [];
    mockLinks = [];
    mockRole = ROLE_MEMBER;
    renderSchedule();
    await user.click(screen.getByRole('button', { name: 'commit-draft' }));
    const sentence = 'New item added at the end of the plan, at the top level.';
    expect(useTrailStore.getState().entries.map((e) => e.text)).toEqual([sentence]);
    expect(getActLiveRegion()).toHaveTextContent(sentence);
  });

  it('records nothing for a draft row the server refused', () => {
    nextCreateTaskFails = true;
    mockTasks = [];
    mockLinks = [];
    mockRole = ROLE_MEMBER;
    renderSchedule();
    act(() => {
      screen.getByRole('button', { name: 'commit-draft' }).click();
    });
    expect(useTrailStore.getState().entries).toHaveLength(0);
  });
});

/**
 * `?author=task` (#2952) is the fifth caller of `createNewTask` and the only one whose
 * sentence branches at runtime — so it is the one most likely to be wrong, and it was
 * asserted by nothing (#3018). It is also the only insert the user did not watch land,
 * which is why naming a row that is not there would be the worst failure here.
 */
describe('ScheduleView — the ?author=task deep link announces where it landed (#3018)', () => {
  it('names the container when the link names one', () => {
    mockRole = ROLE_MEMBER;
    renderSchedule([`/?author=task&${AUTHOR_PARENT_PARAM}=t1`]);
    expect(useTrailStore.getState().entries.map((e) => e.text)).toEqual([
      'New item added under Alpha Platform Upgrade.',
    ]);
  });

  it('falls back to the anchorless sentence rather than naming "Untitled"', () => {
    // A stale or foreign `parent` id — and the same shape as the tasks query not
    // having resolved. `actRow` would render `{ name: '' }` as "Untitled", which
    // names a row that is not there.
    mockRole = ROLE_MEMBER;
    renderSchedule([`/?author=task&${AUTHOR_PARENT_PARAM}=no-such-row`]);
    const texts = useTrailStore.getState().entries.map((e) => e.text);
    expect(texts).toEqual(['New item added at the end of the plan, at the top level.']);
    expect(texts[0]).not.toContain('Untitled');
  });
});

describe('ScheduleView — escape guard when a row menu is open', () => {
  it('does not clear the selection while a build-mode row menu is open', () => {
    renderSchedule();
    act(() => useScheduleStore.getState().setSelectedTaskId('t3'));
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Row actions');
    document.body.appendChild(menu);
    act(() => {
      capturedKeyBindings['escape']?.(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    // The menu owns Escape first — selection must survive.
    expect(useScheduleStore.getState().selectedTaskId).toBe('t3');
    expect(fakeEngine.selectTask).not.toHaveBeenCalled();
    menu.remove();
  });
});

describe('ScheduleView — canvas engine events', () => {
  function captureEngineHandlers() {
    const handlers: Record<string, (arg: unknown) => void> = {};
    (fakeEngine.on as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
      (evt: string, cb: (arg: unknown) => void) => {
        handlers[evt] = cb;
        return vi.fn();
      },
    );
    return handlers;
  }

  it('opens the drawer and selects the bar on a canvas task-open (double-click)', async () => {
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['task-open']).toBeDefined());
    act(() => handlers['task-open']({ id: 't2' }));
    expect(useScheduleStore.getState().selectedTaskId).toBe('t2');
    expect(fakeEngine.selectTask).toHaveBeenCalledWith('t2');
    expect(
      screen.getByRole('dialog', { name: 'Task drawer Discovery & Design' }),
    ).toBeInTheDocument();
  });

  it('commits a drag-to-link gesture as an FS/0-lag dependency for an admin', async () => {
    mockRole = ROLE_ADMIN;
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).toHaveBeenCalledWith(
      { predecessor: 't2', successor: 't3', dep_type: 'FS', lag: 0 },
      expect.anything(),
    );
  });

  it('ignores a drag-to-link gesture for a read-only viewer', async () => {
    mockRole = ROLE_VIEWER;
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).not.toHaveBeenCalled();
  });

  it('skips the link mutation and warns when offline', async () => {
    mockRole = ROLE_ADMIN;
    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith(expect.stringMatching(/offline/i));
    onLineSpy.mockRestore();
  });

  it('announces the link on success via the polite aria-live region', async () => {
    mockRole = ROLE_ADMIN;
    addDepMutate.mockImplementation((_vars: unknown, opts: { onSuccess?: () => void }) =>
      opts.onSuccess?.(),
    );
    const handlers = captureEngineHandlers();
    const { container } = renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    const polite = container.querySelector('[aria-live="polite"][aria-atomic="true"]');
    expect(polite?.textContent).toBe('Linked Discovery & Design → Backend Implementation.');
  });

  it('surfaces a circular-dependency error toast when the link would cycle', async () => {
    mockRole = ROLE_ADMIN;
    addDepMutate.mockImplementation((_vars: unknown, opts: { onError?: (e: unknown) => void }) =>
      opts.onError?.({ cyclic: true }),
    );
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/circular dependency/i));
  });

  // ── The two gates are not one gate (#3053) ────────────────────────────────
  //
  // `readOnly` used to front task-content authoring AND dependency authoring,
  // which are different server rules with no containment either way:
  //
  //   task content   `IsProjectPlanAuthor`  role >= MEMBER minus the 200–299 band
  //   dependencies   `IsProjectScheduler`   role >= SCHEDULER
  //
  // So the single boolean was wrong for exactly one band whichever way it went.
  // These two cases pin the ruling (#3053, 2026-08-25: a Scheduler MAY author
  // dependencies) from both sides, and they are the pair that would both pass
  // again if someone re-collapsed the flags — one of them always fails first.
  //
  // The server side is pinned by
  // `tests/apps/access/test_rbac.py::TestDependencyAuthoringBand`; these assert
  // the client mirrors it rather than re-deriving a second rule.

  it('commits a drag-to-link gesture for a Scheduler, who cannot author task content', async () => {
    // The regression #3034 introduced. `can_author` is FALSE for this band —
    // `serverCanAuthor()` reproduces the server's band exclusion — so a gate
    // derived from it alone withholds a gesture the server answers 200.
    mockRole = ROLE_SCHEDULER;
    expect(serverCanAuthor()).toBe(false);
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).toHaveBeenCalledWith(
      { predecessor: 't2', successor: 't3', dep_type: 'FS', lag: 0 },
      expect.anything(),
    );
  });

  it('withholds drag-to-link from a Member, who may author task content', async () => {
    // The mirror image, and the half this file used to assert the other way
    // round. A Member is an author of ROWS (`can_author` true) and is refused
    // EDGES: `DependencySerializer._authorize_same_project_edge` runs
    // `check_object_permissions` on both endpoint tasks, so `IsProjectScheduler`
    // 403s them. Offering the gesture here is a false affordance, not a right.
    mockRole = ROLE_MEMBER;
    expect(serverCanAuthor()).toBe(true);
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).not.toHaveBeenCalled();
  });

  it('Read mode suppresses the link for a reader who can flip back out of it', async () => {
    // ⌥A is the user's own "don't let me edit" choice, so it overlays the
    // permission for anyone who can see the pill and press the key.
    mockRole = ROLE_ADMIN;
    window.localStorage.setItem('trueppm.schedule.authorMode.test-user-1.project-1', 'read');
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).not.toHaveBeenCalled();
  });

  it('a stale Read preference does not strand a Scheduler, who has no toggle', async () => {
    // The mode pill and the ⌥A binding both sit behind `hasEditRights`, and the
    // preference is per-user-per-project localStorage — so an Admin who chose Read
    // and was later moved to Scheduler carries 'read' in with them and has nothing
    // on screen to flip it back. A choice you cannot reverse is not a choice, and
    // honoring it here would reintroduce the exact stranding this issue is about.
    mockRole = ROLE_SCHEDULER;
    window.localStorage.setItem('trueppm.schedule.authorMode.test-user-1.project-1', 'read');
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).toHaveBeenCalledWith(
      { predecessor: 't2', successor: 't3', dep_type: 'FS', lag: 0 },
      expect.anything(),
    );
  });

  it('a FAILED role read does not withhold the link — that is unsettled, not denial', async () => {
    // `useCurrentUserRole` has `retry: false`, so one dropped request is terminal
    // and leaves `role === null` forever with no `refetch` wired here. Reading that
    // as "no" would take drag-to-link off an Admin for the life of the page, while
    // `canEditTaskRow` — which treats the same state as unsettled — keeps their row
    // editing on the very same canvas. #2961's rule, applied to this gate.
    mockRole = null;
    mockRoleError = true;
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).toHaveBeenCalled();
  });

  it('a plain non-member (null role, no error) is still refused', async () => {
    // The state the clause above must not swallow. A non-member ALSO has a null
    // role — permanently — so "null means unsettled" would hand the gesture to
    // anyone who can load the page. Only `isError` distinguishes the two.
    mockRole = null;
    mockRoleError = false;
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(addDepMutate).not.toHaveBeenCalled();
  });

  it('tells the engine to withhold the handle and the arm, not just the commit', async () => {
    // Swallowing the drop at commit still paints the grab point and offers the
    // crosshair — the false affordance #2949 ruled against. The engine is told,
    // so a refused reader never arms and `create-link` is never emitted.
    mockRole = ROLE_MEMBER;
    renderSchedule();
    await waitFor(() => expect(fakeEngine.setLinkAuthoring).toHaveBeenCalledWith(false));
  });

  it.each([
    ['lg', true],
    ['md', false],
    ['sm', false],
  ] as const)('at %s, tells the engine bar editing is %s (#5496)', async (width, enabled) => {
    mockBreakpoint = width;
    renderSchedule();
    await waitFor(() => expect(fakeEngine.setBarEditing).toHaveBeenLastCalledWith(enabled));
  });

  it('tells the engine to offer the handle to a Scheduler', async () => {
    mockRole = ROLE_SCHEDULER;
    renderSchedule();
    await waitFor(() => expect(fakeEngine.setLinkAuthoring).toHaveBeenCalledWith(true));
  });

  it('shows a generic error toast for a non-cyclic link failure', async () => {
    mockRole = ROLE_ADMIN;
    addDepMutate.mockImplementation((_vars: unknown, opts: { onError?: (e: unknown) => void }) =>
      opts.onError?.({}),
    );
    const handlers = captureEngineHandlers();
    renderSchedule();
    await waitFor(() => expect(handlers['create-link']).toBeDefined());
    act(() => handlers['create-link']({ sourceId: 't2', targetId: 't3' }));
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/could not create the link/i));
  });
});

describe('ScheduleView — drawer close reverts canvas highlights', () => {
  it('clears selection, hover chain and engine ring when the drawer closes', async () => {
    const user = userEvent.setup();
    renderSchedule(['/?task=t2']);
    await waitFor(() => expect(useScheduleStore.getState().selectedTaskId).toBe('t2'));
    await user.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(useScheduleStore.getState().selectedTaskId).toBeNull();
    expect(fakeEngine.setHoverChain).toHaveBeenCalledWith(null);
    expect(fakeEngine.selectTask).toHaveBeenCalledWith(null);
  });
});

describe('ScheduleView — milestone created side effect', () => {
  it('announces the inserted milestone to the polite aria-live region', async () => {
    pinMilestoneButton();
    const user = userEvent.setup();
    const { container } = renderSchedule();
    await user.click(screen.getByRole('button', { name: '+ Milestone' }));
    await user.click(screen.getByRole('button', { name: 'simulate created' }));
    const polite = container.querySelector('[aria-live="polite"][aria-atomic="true"]');
    expect(polite?.textContent).toBe('Milestone Go-Live inserted at Nov 14, 2026');
  });
});

describe('ScheduleView — build mode (default on desktop, #2682)', () => {
  it("opens the cheatsheet from the mode chip (#3263 — the retired pill's job)", async () => {
    // #3263 merged `BuildModePill` into the mode chip. The pill's only act was
    // opening this dialog, so the replacement ships in the same change that
    // removes it — the way IN to the keyboard surface must not become owed.
    const user = userEvent.setup();
    renderSchedule();
    const chip = screen.getByTestId('schedule-mode-chip');
    expect(chip).toBeInTheDocument();
    await user.click(chip);
    await user.click(screen.getByRole('menuitem', { name: /Keyboard shortcuts/ }));
    expect(screen.getByRole('dialog', { name: /schedule shortcuts/i })).toBeInTheDocument();
  });

  it('toggles the cheatsheet with the ? key binding', () => {
    renderSchedule();
    expect(screen.queryByRole('dialog', { name: /schedule shortcuts/i })).toBeNull();
    const preventDefault = vi.fn();
    const e = { preventDefault } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['?']?.(e));
    expect(preventDefault).toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: /schedule shortcuts/i })).toBeInTheDocument();
    act(() => capturedKeyBindings['?']?.(e));
    expect(screen.queryByRole('dialog', { name: /schedule shortcuts/i })).toBeNull();
  });

  it('does not open the cheatsheet with ? while a modal dialog is up', () => {
    renderSchedule();
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    try {
      act(() => capturedKeyBindings['?']?.(e));
      expect(screen.queryByRole('dialog', { name: /schedule shortcuts/i })).toBeNull();
      // A closed drawer keeps `aria-modal`; it must not hold the key.
      modal.setAttribute('aria-hidden', 'true');
      act(() => capturedKeyBindings['?']?.(e));
      expect(screen.getByRole('dialog', { name: /schedule shortcuts/i })).toBeInTheDocument();
    } finally {
      modal.remove();
    }
  });

  it('renders the blank canvas and creates the first task from the draft row', async () => {
    const user = userEvent.setup();
    mockTasks = [];
    mockLinks = [];
    renderSchedule();
    // The blank canvas: a live outline row plus the quiet fill panel (#2733).
    expect(
      screen.getByRole('complementary', { name: /ways to fill this project/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Add item' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'commit-draft' }));
    expect(createTaskMutate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Pour foundations', duration: 1, parent_id: null }),
      expect.objectContaining({ onError: expect.any(Function) as unknown }),
    );
  });
});

describe('ScheduleView — apply a template from the blank canvas (#3423)', () => {
  const offer = () => screen.queryByRole('button', { name: 'Apply a template' });

  it.each(['pending', 'running', undefined, 'failed'])(
    'after the 60s exit, offers it only once the apply has ended (status %s)',
    (status) => {
      // The skeleton gives up at 60s but the job may still write, and picking another
      // template then would write both.
      vi.useFakeTimers();
      try {
        mockTasks = [];
        mockLinks = [];
        mockRole = ROLE_ADMIN;
        mockApplicationStatus = status;
        renderSchedule(['/?templateApplication=app-1']);
        act(() => {
          vi.advanceTimersByTime(60_000);
        });
        expect(
          screen.getByRole('complementary', { name: /ways to fill this project/i }),
        ).toBeInTheDocument();
        expect(offer() !== null).toBe(status === 'failed');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('withholds it when the followed application cannot be read', () => {
    // The first read and its retry failed: no data, and no longer pending. The job may
    // still be writing.
    mockTasks = [];
    mockLinks = [];
    mockRole = ROLE_ADMIN;
    mockApplicationUnreadable = true;
    renderSchedule(['/?templateApplication=app-1']);
    expect(
      screen.getByRole('complementary', { name: /ways to fill this project/i }),
    ).toBeInTheDocument();
    expect(offer()).toBeNull();
  });

  it('stops following the application when the view switches project', () => {
    mockTasks = [];
    mockLinks = [];
    mockRole = ROLE_ADMIN;
    mockApplicationStatus = 'failed';
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/?templateApplication=app-1']}>
          <ScheduleView />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(tree());
    expect(screen.getByTestId('seed-failure-banner')).toBeInTheDocument();
    mockProjectId = 'project-2';
    view.rerender(tree());
    expect(screen.queryByTestId('seed-failure-banner')).toBeNull();
  });

  it('offers it to a Project Manager on an empty project, and opens the gallery', async () => {
    mockTasks = [];
    mockLinks = [];
    mockRole = ROLE_ADMIN;
    renderSchedule();
    await userEvent.click(offer()!);
    expect(screen.getByRole('dialog', { name: 'Apply a template' })).toBeInTheDocument();
  });

  it('withholds it from a role the server would refuse', () => {
    mockTasks = [];
    mockLinks = [];
    mockRole = ROLE_MEMBER;
    renderSchedule();
    expect(
      screen.getByRole('complementary', { name: /ways to fill this project/i }),
    ).toBeInTheDocument();
    expect(offer()).toBeNull();
  });

  it('withholds it on an archived project', () => {
    mockTasks = [];
    mockLinks = [];
    mockRole = ROLE_ADMIN;
    mockArchived = true;
    renderSchedule();
    expect(offer()).toBeNull();
  });

  it.each([
    [ROLE_ADMIN, false, 'true'],
    [ROLE_MEMBER, false, 'false'],
    [ROLE_ADMIN, true, 'false'],
  ])(
    'hands the phone surface the offer by role %s, archived %s (#5579)',
    (role, archived, want) => {
      mockTasks = [];
      mockLinks = [];
      mockRole = role;
      mockArchived = archived;
      mockMobile = true;
      renderSchedule();
      expect(screen.getByTestId('mobile-schedule')).toHaveAttribute('data-template-apply', want);
    },
  );

  it.each([
    [ROLE_ADMIN, true],
    [ROLE_MEMBER, false],
  ])('offers it on the Agile empty state by role %s (#5579)', (role, shown) => {
    mockTasks = [];
    mockLinks = [];
    mockRole = role;
    mockEffectiveMethodology = 'AGILE';
    renderSchedule();
    expect(screen.getByText('No dated work to show yet')).toBeInTheDocument();
    expect(offer() !== null).toBe(shown);
  });

  it('is not offered once the project has rows', () => {
    mockRole = ROLE_ADMIN;
    renderSchedule();
    expect(offer()).toBeNull();
  });
});

describe('ScheduleView — Alt+A Author/Read toggle (#2727, ADR-0776 §5)', () => {
  // The hook persists to localStorage keyed by user+project — clear it so
  // one test's toggle doesn't leak into the next test's "fresh mount" default.
  beforeEach(() => {
    window.localStorage.removeItem('trueppm.schedule.authorMode.test-user-1.project-1');
  });

  it('defaults to Author mode: pill reads "Author" and create controls stay enabled', () => {
    pinMilestoneButton();
    renderSchedule();
    const pill = screen.getByTestId('schedule-mode-chip');
    expect(pill).toHaveTextContent(/^Author/);
    expect(screen.getByRole('button', { name: '+ Milestone' })).toBeEnabled();
  });

  it('puts the mode chip ahead of the create controls (#3748)', () => {
    renderSchedule();
    const chip = screen.getByTestId('schedule-mode-chip');
    const addItem = screen.getByRole('button', { name: 'Add item' });
    expect(chip.compareDocumentPosition(addItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('clicking the pill switches to Read mode and hides create controls', async () => {
    pinMilestoneButton();
    const user = userEvent.setup();
    enableStructureButtons();
    renderSchedule();
    await toggleAuthorMode(user);
    expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent('Read only');
    // Absent, not disabled, since #3748 — the chip ahead of them names the way back.
    expect(screen.queryByRole('button', { name: 'Add item' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Milestone' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Phase' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-rows-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ungroup-rows-button')).not.toBeInTheDocument();
  });

  it('Alt+A toggles the same as clicking the pill', () => {
    renderSchedule();
    expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Author/);
    const preventDefault = vi.fn();
    const e = { preventDefault } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['alt+a']?.(e));
    expect(preventDefault).toHaveBeenCalled();
    expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent('Read');
    act(() => capturedKeyBindings['alt+a']?.(e));
    expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Author/);
  });

  describe('on a baselined plan (#3748)', () => {
    const ACK_KEY = 'trueppm.schedule.baselineAck.test-user-1.project-1';
    const MODE_KEY = 'trueppm.schedule.authorMode.test-user-1.project-1';
    beforeEach(() => {
      mockBaselines = [{ id: 'bl-1', name: 'Baseline v1', is_active: true }];
    });

    it('never asks on Author → Read', async () => {
      const user = userEvent.setup();
      renderSchedule();
      await toggleAuthorMode(user);
      expect(screen.queryByTestId('baselined-author-confirm')).not.toBeInTheDocument();
      expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Read only/);
    });

    it('asks on Read → Author, and Stay in Read keeps Read', async () => {
      const user = userEvent.setup();
      renderSchedule();
      await toggleAuthorMode(user);
      await toggleAuthorMode(user);
      const dialog = screen.getByRole('dialog', { name: 'This plan has a baseline' });
      expect(dialog).toHaveTextContent('Baseline v1');
      // A Member cannot capture, so the sentence names someone who can (ux-review §6.3).
      expect(dialog).toHaveTextContent('ask a project admin to capture a new baseline');
      expect(dialog).not.toHaveTextContent('Project actions → Capture baseline');
      await user.click(within(dialog).getByRole('button', { name: 'Stay in Read' }));
      expect(screen.queryByTestId('baselined-author-confirm')).not.toBeInTheDocument();
      expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Read only/);
      expect(window.localStorage.getItem(ACK_KEY)).toBeNull();
    });

    it('points an Admin at the capture action by name', async () => {
      mockRole = ROLE_ADMIN;
      const user = userEvent.setup();
      renderSchedule();
      await toggleAuthorMode(user);
      await toggleAuthorMode(user);
      expect(screen.getByRole('dialog', { name: 'This plan has a baseline' })).toHaveTextContent(
        'Project actions → Capture baseline',
      );
    });

    it('Switch to Author enters Author and does not ask again for the same baseline', async () => {
      const user = userEvent.setup();
      renderSchedule();
      await toggleAuthorMode(user);
      await toggleAuthorMode(user);
      await user.click(screen.getByRole('button', { name: 'Switch to Author' }));
      expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(
        /^Author · vs Baseline v1$/,
      );
      expect(window.localStorage.getItem(ACK_KEY)).toBe('bl-1');
      await toggleAuthorMode(user);
      await toggleAuthorMode(user);
      expect(screen.queryByTestId('baselined-author-confirm')).not.toBeInTheDocument();
      expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Author/);
    });

    it('asks again when a different baseline is active than the one acknowledged', async () => {
      window.localStorage.setItem(ACK_KEY, 'bl-old');
      window.localStorage.setItem(MODE_KEY, 'read');
      const user = userEvent.setup();
      renderSchedule();
      await waitFor(() =>
        expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Read only/),
      );
      await toggleAuthorMode(user);
      expect(screen.getByRole('dialog', { name: 'This plan has a baseline' })).toBeInTheDocument();
    });

    it('asks when the baselines read has not settled — unresolved is not "none" (rule 392)', async () => {
      mockBaselines = undefined;
      const user = userEvent.setup();
      renderSchedule();
      await toggleAuthorMode(user);
      await toggleAuthorMode(user);
      const dialog = screen.getByRole('dialog', { name: 'This plan may have a baseline' });
      expect(dialog).not.toHaveTextContent("You won't be asked again");
    });

    it('Alt+A goes through the same gate and announces nothing until the mode changes', () => {
      renderSchedule();
      const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
      act(() => capturedKeyBindings['alt+a']?.(e));
      expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Read only/);
      act(() => capturedKeyBindings['alt+a']?.(e));
      expect(screen.getByRole('dialog', { name: 'This plan has a baseline' })).toBeInTheDocument();
      expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Read only/);
    });
  });

  it('is not a permission change — the server role gate still applies independently', () => {
    pinMilestoneButton();
    mockRole = ROLE_VIEWER;
    renderSchedule();
    // A Viewer is already readOnly via the role gate, before Read mode is ever
    // touched — Author/Read layers on top, it doesn't replace this. Since
    // #2949 that shows up as the apparatus being absent rather than disabled,
    // and the toggle itself is gone: there is no mode for a viewer to be in.
    expect(screen.queryByRole('button', { name: '+ Milestone' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('schedule-mode-chip')).not.toBeInTheDocument();
    expect(screen.getByTestId('schedule-view-only')).toBeInTheDocument();
  });

  it('persists the preference per-user per-project across a remount', async () => {
    const user = userEvent.setup();
    const { unmount } = renderSchedule();
    await toggleAuthorMode(user);
    expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent('Read');
    unmount();
    renderSchedule();
    await waitFor(() => expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent('Read'));
  });
});

/**
 * #3809: an editor who chose Read could still rename a task and run every
 * row-menu structural act — `TaskListRow` checked only RBAC (`canEdit`),
 * never `readOnly`, so Read mode's own "look, don't touch" promise (ADR-0776
 * §5) did not reach the row.
 *
 * Web rule 302's row-level clause is the fix's shape, not just its target: an
 * editor in Read keeps the whole apparatus present (menu items, F2, the name
 * cell) and a gesture on it explains itself, rather than the silent no-op
 * rule 302 reserves for a reader with no rights at all (that half is pinned
 * in `TaskListRow.noEditRights.test.tsx`). `buildModeApi` is the one choke
 * point every structural verb — row menu, keyboard chord, and (already
 * gated) toolbar — calls into, so asserting on `capturedBuildMode` directly
 * covers the menu and the keyboard chord in the same assertion: both call the
 * exact same function.
 */
describe('ScheduleView — Read mode refuses structural acts and renames, not silently (#3809)', () => {
  it('threads Read mode down to the outline panel, where the row keeps the apparatus present', async () => {
    const user = userEvent.setup();
    renderSchedule();
    expect(screen.getByTestId('task-list-panel')).toHaveAttribute('data-read-only', 'false');
    await toggleAuthorMode(user);
    expect(screen.getByTestId('task-list-panel')).toHaveAttribute('data-read-only', 'true');
  });

  it('refuses indent with an explanation, and records no act', async () => {
    const user = userEvent.setup();
    renderSchedule();
    await toggleAuthorMode(user);
    act(() => capturedBuildMode!.indent('t3'));
    expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(READ_ONLY_REFUSAL);
    expect(useTrailStore.getState().entries).toHaveLength(0);
  });

  it('refuses delete — the mutation never fires', async () => {
    const user = userEvent.setup();
    renderSchedule();
    await toggleAuthorMode(user);
    act(() => capturedBuildMode!.deleteTask('t2'));
    expect(deleteTaskMutate).not.toHaveBeenCalled();
    expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(READ_ONLY_REFUSAL);
  });

  it('refuses convert-to-milestone on an ordinary row, ahead of the summary-row refusal', async () => {
    // t2 is neither a summary nor already a milestone, so a refusal here can
    // only be the Read-mode guard — never `MILESTONE_REFUSES_SUMMARY`, which
    // is what makes this the regression net for guard ORDER, not just presence.
    const user = userEvent.setup();
    renderSchedule();
    await toggleAuthorMode(user);
    act(() => capturedBuildMode!.convertToMilestone('t2'));
    expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(READ_ONLY_REFUSAL);
  });

  it('leaves the apparatus fully working once switched back to Author', async () => {
    const user = userEvent.setup();
    renderSchedule();
    await toggleAuthorMode(user);
    await toggleAuthorMode(user);
    expect(screen.getByTestId('task-list-panel')).toHaveAttribute('data-read-only', 'false');
    act(() => capturedBuildMode!.deleteTask('t2'));
    expect(deleteTaskMutate).toHaveBeenCalled();
  });

  it('deletes a subtree at once, as one change that the trail can undo', () => {
    renderSchedule();
    act(() => capturedBuildMode!.deleteTask(['t2', 't3']));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteTaskMutate).toHaveBeenCalledTimes(1);
    const [targets, handlers] = deleteTaskMutate.mock.calls[0] as [
      { id: string }[],
      DeleteHandlers,
    ];
    expect(targets.map((x) => x.id)).toEqual(['t2', 't3']);

    const receipt = makeReceipt([{ name: 'Build' }, { name: 'Frame', cascaded: true }]);
    act(() => handlers.onDeleted!(receipt));
    const entry = newestUndoableEntry(useTrailStore.getState().entries)!;
    expect(entry.text).toContain('Build');
    expect(entry.operationId).toBe(deleteTrailHandle(receipt));

    act(() => handlers.onUndone!(receipt));
    expect(newestUndoableEntry(useTrailStore.getState().entries)).toBeNull();
  });
});

describe("ScheduleView — the authoring gate is the server's can_author (#3034)", () => {
  // ADR-0773 §(d) names `ProjectSerializer.can_author` "the web gate", and the
  // Designer ignored it: `hasEditRights` was `canEditTask(currentRole)`, a plain
  // `role >= ROLE_MEMBER` test. ROLE_SCHEDULER (200) passes that and is refused
  // by the server, so a Scheduler was handed the full apparatus and then refused
  // two different ways — paste-many 403s outright, while a single row COMMITS and
  // every subsequent keystroke 403s.
  //
  // The `mockRole` in these tests stays SCHEDULER on purpose. That is what makes
  // them a regression net: they only pass while the gate reads the server field,
  // and go red the moment anyone re-derives it from the ordinal.

  it('a Scheduler sees the same absence a Viewer sees — no pill, no insert, no apparatus', () => {
    pinMilestoneButton();
    mockRole = ROLE_SCHEDULER;
    renderSchedule();
    expect(screen.queryByTestId('schedule-mode-chip')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Milestone' })).not.toBeInTheDocument();
    expect(screen.getByTestId('schedule-view-only')).toBeInTheDocument();
  });

  it('a Scheduler still reads the schedule — this hides authoring, not data', () => {
    mockRole = ROLE_SCHEDULER;
    renderSchedule();
    // Read access is untouched: the rows and the forecast are both present. The
    // #2949 rule is "the authoring apparatus is absent", not "the view is empty".
    expect(screen.getByTestId('forecast-bar')).toBeInTheDocument();
  });

  it('a Member is unaffected — the band exclusion is not a raised floor', () => {
    mockRole = ROLE_MEMBER;
    renderSchedule();
    expect(screen.getByTestId('schedule-mode-chip')).toBeInTheDocument();
    expect(screen.queryByTestId('schedule-view-only')).not.toBeInTheDocument();
  });

  it('withholds the apparatus until the project detail resolves', () => {
    // `can_author` absent (the query has not landed) reads as "no", so the pill
    // never flashes on for the non-author majority and then vanishes. The role
    // says ADMIN in BOTH halves precisely to show it is the project query — not
    // the role query — that the gate now waits on.
    mockRole = ROLE_ADMIN;
    mockCanAuthorOverride = 'unresolved';
    renderSchedule();
    expect(screen.queryByTestId('schedule-mode-chip')).not.toBeInTheDocument();
    expect(screen.getByTestId('schedule-view-only')).toBeInTheDocument();

    cleanup();
    mockCanAuthorOverride = undefined; // resolved; derives true from ROLE_ADMIN
    renderSchedule();
    expect(screen.getByTestId('schedule-mode-chip')).toBeInTheDocument();
  });
});

describe('ScheduleView — role still loading (pessimistic gating)', () => {
  it('hides admin-only Import but keeps the forecast surface while role is null', () => {
    mockRole = null;
    renderSchedule();
    const menu = screen.getByRole('group', { name: 'Project actions' });
    expect(menu).not.toHaveTextContent('Import from MS Project…');
    expect(menu).not.toHaveTextContent('Share this schedule…');
    // Monte Carlo carries no role gate at all (#2492) — see the dedicated
    // describe below for the full role matrix.
    expect(screen.getByTestId('forecast-bar')).toBeInTheDocument();
  });
});

describe('ScheduleView — forecast surface is not role-gated (#2492)', () => {
  // The forecast is a read: the server grants it to any project member
  // (IsProjectMember on run_monte_carlo / MonteCarloHistoryView) and the mobile
  // card is ungated. The desktop bar previously gated at Member+, so a Viewer
  // saw P50/P80/P95 on a phone and not on a laptop. Asserting every role here
  // is what stops the gate being reintroduced.
  it.each([
    ['viewer', ROLE_VIEWER],
    ['member', ROLE_MEMBER],
    ['admin', ROLE_ADMIN],
    ['unresolved (null)', null],
  ])('desktop and mobile forecast surfaces agree for a %s', (_label, role) => {
    mockRole = role;
    renderSchedule();
    expect(screen.getByTestId('forecast-bar')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-mc')).toBeInTheDocument();
  });
});

describe('ScheduleView — buildModeApi.duplicateSubtree (#2727, ADR-0776 §2)', () => {
  // FIXTURE_TASKS: t1 "Alpha Platform Upgrade" (root, wbs 1) has children
  // t2 "Discovery & Design" (leaf), t3, t4, t5, t6 (all wbs 1.x); t7
  // "Documentation" (root, wbs 2) is a separate, unrelated leaf.

  it('duplicates a leaf as a single row with the "(copy)" suffix', async () => {
    renderSchedule();
    act(() => {
      capturedBuildMode!.duplicateSubtree('t2');
    });
    await waitFor(() => expect(createTaskMutateAsync).toHaveBeenCalledTimes(1));
    expect(createTaskMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Discovery & Design (copy)',
        parent_id: 't1',
        duration: 10,
      }),
    );
  });

  it('duplicates a summary and its full subtree, remapping parent_id top-down', async () => {
    renderSchedule();
    act(() => {
      capturedBuildMode!.duplicateSubtree('t1');
    });
    // t1 + its 5 children (t2..t6) = 6 sequential creates.
    await waitFor(() => expect(createTaskMutateAsync).toHaveBeenCalledTimes(6));
    const [rootPayload] = createTaskMutateAsync.mock.calls[0];
    expect(rootPayload).toMatchObject({ name: 'Alpha Platform Upgrade (copy)', parent_id: null });
    // The mock hands out ids "dup-task-N" in call order — the root's clone is dup-task-1.
    const childPayloads = createTaskMutateAsync.mock.calls.slice(1).map(([p]) => p);
    for (const payload of childPayloads) {
      expect(payload.parent_id).toBe('dup-task-1');
      expect(payload.name).not.toMatch(/\(copy\)/); // descendants keep their source name
    }
  });

  it('refuses the "Added to sprint" Undo while offline (#5618)', async () => {
    mockTasks = FIXTURE_TASKS.map((t) => (t.id === 't2' ? { ...t, sprintId: 's1' } : t));
    mockSprints = [{ id: 's1', name: 'Sprint 4', state: 'ACTIVE' }];
    renderSchedule();
    act(() => {
      capturedBuildMode!.duplicateSubtree('t2');
    });
    await waitFor(() =>
      expect(useScheduleStore.getState().scheduleActionToast?.action?.label).toBe('Undo'),
    );
    updateTaskMutate.mockClear();
    await pressOffline(useScheduleStore.getState().scheduleActionToast!.action!.onClick);
    expect(updateTaskMutate).not.toHaveBeenCalled();
    mockSprints = [];
  });

  it('names what was not cloned in the closing toast (#2919)', async () => {
    mockTasks = FIXTURE_TASKS.map((t) => ({ ...t, assignees: [] }));
    renderSchedule();
    act(() => {
      capturedBuildMode!.duplicateSubtree('t2');
    });
    await waitFor(() =>
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
        'Duplicated. Assignees and dependencies were not copied.',
      ),
    );
    // No source assignees -> nothing to offer.
    expect(useScheduleStore.getState().scheduleActionToast?.action).toBeUndefined();
  });

  it('offers Copy assignees when a source row had assignees, and writes owners to the clone (#2919)', async () => {
    mockTasks = FIXTURE_TASKS.map((t) =>
      t.id === 't2' ? { ...t, assignees: [{ resourceId: 'r1', name: 'Ana', units: 0.5 }] } : t,
    );
    renderSchedule();
    act(() => {
      capturedBuildMode!.duplicateSubtree('t2');
    });
    await waitFor(() =>
      expect(useScheduleStore.getState().scheduleActionToast?.action?.label).toBe('Copy assignees'),
    );
    act(() => {
      useScheduleStore.getState().scheduleActionToast!.action!.onClick();
    });
    expect(updateTaskMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dup-task-1', owners: [{ resource: 'r1', units: 0.5 }] }),
    );
    await waitFor(() =>
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe('Assignees copied'),
    );
  });

  it('reports a partial failure truthfully instead of claiming success (#2919)', async () => {
    const ana = [{ resourceId: 'r1', name: 'Ana', units: 0.5 }];
    mockTasks = FIXTURE_TASKS.map((t) =>
      t.id === 't2' || t.id === 't3' ? { ...t, assignees: ana } : { ...t, assignees: [] },
    );
    updateTaskMutateAsync.mockImplementation((vars: Record<string, unknown>) =>
      vars.id === 'dup-task-2' ? Promise.reject(new Error('400')) : Promise.resolve({}),
    );
    renderSchedule();
    act(() => {
      capturedBuildMode!.duplicateSubtree('t1');
    });
    await waitFor(() =>
      expect(useScheduleStore.getState().scheduleActionToast?.action?.label).toBe('Copy assignees'),
    );
    act(() => {
      useScheduleStore.getState().scheduleActionToast!.action!.onClick();
    });
    await waitFor(() =>
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
        "Copied assignees to 1 of 2 tasks; 1 couldn't be assigned.",
      ),
    );
  });

  it('skips parent clones when copying assignees — the server refuses owners on a summary (#2919)', async () => {
    const ana = [{ resourceId: 'r1', name: 'Ana', units: 0.5 }];
    // t1 is the summary; t2 is a leaf child. Only the leaf clone may be PATCHed.
    mockTasks = FIXTURE_TASKS.map((t) =>
      t.id === 't1' || t.id === 't2' ? { ...t, assignees: ana } : { ...t, assignees: [] },
    );
    renderSchedule();
    act(() => {
      capturedBuildMode!.duplicateSubtree('t1');
    });
    await waitFor(() =>
      expect(useScheduleStore.getState().scheduleActionToast?.action?.label).toBe('Copy assignees'),
    );
    act(() => {
      useScheduleStore.getState().scheduleActionToast!.action!.onClick();
    });
    await waitFor(() => expect(updateTaskMutateAsync).toHaveBeenCalledTimes(1));
    // dup-task-1 is the root (parent) clone; it must not be written.
    expect(updateTaskMutateAsync).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dup-task-1' }),
    );
    expect(updateTaskMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dup-task-2' }),
    );
  });

  it('is a no-op when the task is not found in the tree', () => {
    renderSchedule();
    act(() => {
      capturedBuildMode!.duplicateSubtree('does-not-exist');
    });
    expect(createTaskMutateAsync).not.toHaveBeenCalled();
  });

  it('multi-select: does not duplicate a selected row hidden in a folded phase', async () => {
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t7'));
    act(() => capturedBuildMode!.focus.selectIds(['t2', 't7']));
    act(() => useWbsStore.setState({ expandedIds: new Set<string>() }));
    act(() => {
      capturedBuildMode!.duplicateSubtree('t7');
    });
    await waitFor(() => expect(createTaskMutateAsync).toHaveBeenCalled());
    await act(async () => {});
    expect(createTaskMutateAsync.mock.calls.map(([v]) => v.name)).toEqual(['Documentation (copy)']);
  });

  it('multi-select: a folded selected phase is still duplicated with everything in it', async () => {
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t7'));
    act(() => capturedBuildMode!.focus.selectIds(['t1', 't7']));
    act(() => useWbsStore.setState({ expandedIds: new Set<string>() }));
    act(() => {
      capturedBuildMode!.duplicateSubtree('t7');
    });
    await waitFor(() => expect(createTaskMutateAsync).toHaveBeenCalledTimes(7));
  });

  it('counts only the selected rows that are on the list', () => {
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t7'));
    act(() => capturedBuildMode!.focus.selectIds(['t2', 't3', 't7']));
    const strip = () => document.querySelector('[data-selection-count]');
    expect(strip()).toHaveAttribute('data-selection-count', '3');
    act(() => useWbsStore.setState({ expandedIds: new Set<string>() }));
    expect(strip()).toHaveAttribute('data-selection-count', '1');
  });

  it('multi-select: duplicates only top-level selected nodes as subtree roots', async () => {
    renderSchedule();
    // t2 is a child of t1; selecting both means t2 is already covered by
    // t1's own subtree walk and must not be duplicated a second time. t7 is
    // an unrelated root and gets its own subtree walk. Each dispatch runs in
    // its own act() so `capturedBuildMode` (re-captured on every render) sees
    // the updated focus.state before the next call reads it — combining them
    // in one act() would still read the pre-select state, since dispatch
    // batching doesn't flush mid-callback.
    act(() => {
      capturedBuildMode!.focus.focusRow('t1');
    });
    act(() => {
      capturedBuildMode!.focus.selectIds(['t1', 't2', 't7']);
    });
    act(() => {
      capturedBuildMode!.duplicateSubtree('t1');
    });
    // t1's subtree (t1..t6 = 6) + t7's subtree (t7 = 1) = 7. If t2 were
    // wrongly duplicated a second time as its own root, this would be 8.
    await waitFor(() => expect(createTaskMutateAsync).toHaveBeenCalledTimes(7));
    const names = createTaskMutateAsync.mock.calls.map(([p]) => p.name as string);
    expect(names.filter((n) => n.includes('Discovery & Design'))).toHaveLength(1);
  });
});

describe('ScheduleView — F8/Shift+F8 unresolved-owner-token navigation (#2727, ADR-0776 §3)', () => {
  // useProjectResourcePool is not mocked in this file — the real hook runs
  // against no network client in jsdom and `.data` stays undefined, which
  // the F8 binding treats as an empty roster. An empty roster can never
  // resolve an @token, so every @mention below reads as "unresolved" —
  // exactly the fixture this predicate needs, with no extra mocking.
  const UNRESOLVED_TASKS: Task[] = [
    { ...FIXTURE_TASKS[0], id: 'u1', wbs: '1', name: 'Plan', parentId: null },
    { ...FIXTURE_TASKS[0], id: 'u2', wbs: '2', name: 'Build @nobody', parentId: null },
    { ...FIXTURE_TASKS[0], id: 'u3', wbs: '3', name: 'Ship it', parentId: null },
    { ...FIXTURE_TASKS[0], id: 'u4', wbs: '4', name: 'Review @ghost', parentId: null },
    { ...FIXTURE_TASKS[0], id: 'u5', wbs: '5', name: 'Done', parentId: null },
  ];

  beforeEach(() => {
    mockTasks = UNRESOLVED_TASKS;
    mockLinks = [];
  });

  it('F8 with nothing focused jumps to the first unresolved row', () => {
    renderSchedule();
    const preventDefault = vi.fn();
    act(() => capturedKeyBindings['f8']?.({ preventDefault } as unknown as KeyboardEvent));
    expect(preventDefault).toHaveBeenCalled();
    expect(capturedBuildMode!.focus.state.rowId).toBe('u2');
  });

  it('F8 stops on a row nobody gave a duration, with no paste receipt showing (#2760)', () => {
    mockTasks = [
      { ...FIXTURE_TASKS[0], id: 'u1', wbs: '1', name: 'Plan', parentId: null },
      {
        ...FIXTURE_TASKS[0],
        id: 'u2',
        wbs: '2',
        name: 'Build',
        parentId: null,
        durationIsPlaceholder: true,
      },
    ];
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['f8']?.(e));
    expect(capturedBuildMode!.focus.state.rowId).toBe('u2');
  });

  it('a second F8 advances to the next unresolved row', () => {
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['f8']?.(e));
    act(() => capturedKeyBindings['f8']?.(e));
    expect(capturedBuildMode!.focus.state.rowId).toBe('u4');
  });

  it('F8 wraps around past the last unresolved row', () => {
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['f8']?.(e)); // -> u2
    act(() => capturedKeyBindings['f8']?.(e)); // -> u4
    act(() => capturedKeyBindings['f8']?.(e)); // wraps -> u2
    expect(capturedBuildMode!.focus.state.rowId).toBe('u2');
  });

  it('Shift+F8 with nothing focused jumps to the last unresolved row', () => {
    renderSchedule();
    const preventDefault = vi.fn();
    act(() => capturedKeyBindings['shift+f8']?.({ preventDefault } as unknown as KeyboardEvent));
    expect(preventDefault).toHaveBeenCalled();
    expect(capturedBuildMode!.focus.state.rowId).toBe('u4');
  });

  it('Shift+F8 after F8 moves back to the previous unresolved row', () => {
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['f8']?.(e)); // -> u2
    act(() => capturedKeyBindings['f8']?.(e)); // -> u4
    act(() => capturedKeyBindings['shift+f8']?.(e)); // back -> u2
    expect(capturedBuildMode!.focus.state.rowId).toBe('u2');
  });

  it('is a no-op when no row has an unresolved owner token', () => {
    mockTasks = [{ ...FIXTURE_TASKS[0], id: 'r1', wbs: '1', name: 'Plan', parentId: null }];
    renderSchedule();
    const e = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    act(() => capturedKeyBindings['f8']?.(e));
    expect(capturedBuildMode!.focus.state.rowId).toBeNull();
  });
});

// ───────────────────────────────────────────────────────────────────────────
// #3356 — the Schedule's own action toast had an unconditional auto-dismiss.
// The global `ToastHost` has paused on hover/focus since #2203, and the two
// diverged; these pin the Schedule side of `usePausableAutoDismiss`. Real timers
// with a tiny dwell, not fake ones: this file drives a canvas view with a lot of
// other timing in it, and the assertion here is about the toast surviving wall
// clock, which a short real dwell states directly.
// ───────────────────────────────────────────────────────────────────────────
describe('ScheduleView — action toast auto-dismiss is pausable (#3356)', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function showToast(durationMs = 60) {
    act(() => {
      useScheduleStore.getState().setScheduleActionToast({
        message: 'Deleted “Foundation”',
        durationMs,
        action: { label: 'Undo', onClick: vi.fn() },
      });
    });
  }

  it('dismisses on its own when nothing touches it', async () => {
    // The control for the two below: without it, a toast that never dismisses at
    // all would satisfy both pause assertions vacuously.
    renderSchedule();
    showToast();
    expect(screen.getByTestId('schedule-action-toast')).toBeInTheDocument();
    await act(async () => {
      await wait(250);
    });
    expect(screen.queryByTestId('schedule-action-toast')).not.toBeInTheDocument();
    expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
  });

  it('suspends the dwell while the pointer is over it (WCAG 2.2.1)', async () => {
    renderSchedule();
    showToast();
    const toast = screen.getByTestId('schedule-action-toast');
    fireEvent.mouseEnter(toast);
    await act(async () => {
      await wait(250);
    });
    expect(screen.getByTestId('schedule-action-toast')).toBeInTheDocument();
  });

  it('never removes the toast while it contains focus, so Undo stays reachable', async () => {
    // The defect in user terms: an Admin tabs toward the cascade's Undo and the
    // toast unmounts under the focused control at the dwell, dropping focus to
    // `<body>` (web rules 356(d) and 368; WCAG 2.4.3 Focus Order).
    renderSchedule();
    showToast();
    const toast = screen.getByTestId('schedule-action-toast');
    const undo = within(toast).getByRole('button', { name: 'Undo' });
    act(() => {
      undo.focus();
      fireEvent.focus(undo);
    });
    await act(async () => {
      await wait(250);
    });
    expect(screen.getByTestId('schedule-action-toast')).toBeInTheDocument();
    expect(document.activeElement).toBe(undo);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('gives the Undo button the 44px touch floor (web rule 5)', () => {
    // jsdom has no layout, so this asserts the utility that produces the floor
    // rather than a measured box; the measured box is `e2e/schedule-build-mode`.
    renderSchedule();
    showToast();
    const undo = within(screen.getByTestId('schedule-action-toast')).getByRole('button', {
      name: 'Undo',
    });
    expect(undo.className).toContain('min-h-[44px]');
    expect(undo.className).toContain('min-w-[44px]');
  });
});

// ---------------------------------------------------------------------------
// resolveScheduleSeeding (#3312) — the one predicate the desktop canvas, the
// outline's draft row and the mobile body all answer from, so they cannot
// disagree about whether a template apply is still writing.
// ---------------------------------------------------------------------------

describe('resolveScheduleSeeding (#3312)', () => {
  const base = {
    applicationId: 'app-1',
    status: 'pending' as string | undefined,
    applicationLoading: false,
    timedOut: false,
    taskCount: 0,
  };

  it('is true while the apply is pending or running on an empty project', () => {
    expect(resolveScheduleSeeding({ ...base, status: 'pending' })).toBe(true);
    expect(resolveScheduleSeeding({ ...base, status: 'running' })).toBe(true);
  });

  it('is true before the first poll resolves', () => {
    // The blank canvas painting for even one render lets `BlankOutlineDraftRow`'s
    // mount effect steal the caret — unreproducible, and the exact invitation
    // this state exists to withhold.
    expect(resolveScheduleSeeding({ ...base, status: undefined, applicationLoading: true })).toBe(
      true,
    );
  });

  it('is false when the poll resolved with no status — an errored application', () => {
    // Settled (`applicationLoading: false`) but carrying no status: the query
    // rejected. Treating that as seeding would strand the user on a skeleton for
    // an apply nothing is tracking.
    expect(resolveScheduleSeeding({ ...base, status: undefined, applicationLoading: false })).toBe(
      false,
    );
  });

  it('is false with no application at all — an ordinary blank project', () => {
    expect(resolveScheduleSeeding({ ...base, applicationId: null, applicationLoading: true })).toBe(
      false,
    );
  });

  it('is false once any row has landed', () => {
    // The exit is self-healing: the first seeded row over the WebSocket ends the
    // wait, with no timer and no second poll of our own.
    expect(resolveScheduleSeeding({ ...base, taskCount: 1 })).toBe(false);
  });

  it('is false on every terminal status', () => {
    // `failed` is still not seeding, and that stayed right when it finally got a
    // surface (#3348): the apply rolls back in one transaction, so the project
    // really is empty and a live first row is the correct affordance. The failure
    // is stated by `SeedFailureBanner` ABOVE the canvas, not by this predicate.
    for (const status of ['success', 'failed', 'undone']) {
      expect(resolveScheduleSeeding({ ...base, status })).toBe(false);
    }
  });

  it('is false once timed out, even while the status still says running', () => {
    // The bounded exit. A worker that dies without writing a terminal status
    // leaves the query SUCCEEDING with `running` forever — nothing errors, so
    // without this the skeleton pulses indefinitely over a surface offering no
    // row to type and no template to apply.
    expect(resolveScheduleSeeding({ ...base, status: 'running', timedOut: true })).toBe(false);
    expect(resolveScheduleSeeding({ ...base, applicationLoading: true, timedOut: true })).toBe(
      false,
    );
  });

  it('lets a landed row outrank a still-pending status', () => {
    expect(resolveScheduleSeeding({ ...base, status: 'running', taskCount: 3 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The two effects that make `resolveScheduleSeeding`'s inputs real (#3312).
//
// The predicate above is a pure function and exhaustively covered, but the code
// that SETS its `timedOut` argument and the code that re-derives the rows on the
// terminal transition both live in the component body — the half an extraction
// leaves behind, and the half nothing was looking at. Both were deletable with
// every other test in this file green.
// ---------------------------------------------------------------------------

describe('ScheduleView — the seeding effects (#3312)', () => {
  const SEED_URL = ['/?templateApplication=app-1'];

  it('renders the seeding state on an empty project while the apply is running', () => {
    mockTasks = [];
    mockApplicationStatus = 'running';
    renderSchedule(SEED_URL);
    expect(screen.getByTestId('schedule-seeding-state')).toBeInTheDocument();
  });

  it('falls through to the ordinary empty state after the 60s bounded exit', () => {
    // Web rule 374(a). `running` has no terminal condition when the worker dies
    // without writing one: the query keeps SUCCEEDING, so nothing errors and the
    // skeleton would pulse forever over a surface offering no row to type.
    vi.useFakeTimers();
    try {
      mockTasks = [];
      mockApplicationStatus = 'running';
      renderSchedule(SEED_URL);
      expect(screen.getByTestId('schedule-seeding-state')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(60_000);
      });

      // The status still says `running` — only the timer changed.
      expect(screen.queryByTestId('schedule-seeding-state')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-derives the rows when the apply reports success', async () => {
    // Web rule 374's corollary: `success` does NOT mean the rows are on screen.
    // They ride `task_created` WS events and the fallback poll is 30s on a healthy
    // socket, so without this the user is handed straight back to the
    // caret-stealing draft row the seeding state exists to withhold.
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    try {
      mockTasks = [];
      mockApplicationStatus = 'success';
      renderSchedule(SEED_URL);

      await waitFor(() => {
        const keys = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
        expect(keys.some((k) => k?.includes('tasks'))).toBe(true);
        expect(keys.some((k) => k?.includes('dependencies'))).toBe(true);
      });
    } finally {
      invalidate.mockRestore();
    }
  });

  it('does not re-derive while the apply is still running', async () => {
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    try {
      mockTasks = [];
      mockApplicationStatus = 'running';
      renderSchedule(SEED_URL);
      // Await a real signal rather than sampling immediately — `expect(...).toBe(0)`
      // on the first tick passes before the effect could ever have run.
      await screen.findByTestId('schedule-seeding-state');
      const keys = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
      expect(keys.some((k) => k?.includes('dependencies'))).toBe(false);
    } finally {
      invalidate.mockRestore();
    }
  });

  it('threads the seeding flag into the mobile surface', () => {
    // The mobile arm has no Playwright project, so this is the only layer that
    // pins it — mutating the prop at its call site survived everything before.
    mockMobile = true;
    mockTasks = [];
    mockApplicationStatus = 'running';
    renderSchedule(SEED_URL);
    expect(screen.getByTestId('mobile-schedule')).toHaveAttribute('data-seeding', 'true');
  });

  it('states a failed apply on the mobile surface too', () => {
    // The banner mounts above `ScheduleMainArea`'s `isMobile` early return, so it
    // annotates MobileSchedule's "No items yet" card — which that component's own
    // comment says reads as "the apply failed" and, until #3348, could not confirm.
    // No Playwright project covers the mobile arm, so this is the only layer that
    // pins it.
    mockMobile = true;
    mockTasks = [];
    mockApplicationStatus = 'failed';
    renderSchedule(SEED_URL);
    expect(screen.getByTestId('seed-failure-banner')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-schedule')).toHaveAttribute('data-seeding', 'false');
  });

  it('leaves the mobile surface unseeded with no application in flight', () => {
    mockMobile = true;
    mockTasks = [];
    renderSchedule(['/']);
    expect(screen.getByTestId('mobile-schedule')).toHaveAttribute('data-seeding', 'false');
  });
});

describe('cross-project anchors in the drag preview', () => {
  afterEach(() => {
    mockLifecycle = undefined;
  });

  it.each([
    ['gives both preview paths the anchors', undefined, mockExternalLinks],
    ['gives neither an anchor in a draft project', 'draft' as const, undefined],
  ])('%s', (_name, lifecycle, expected) => {
    mockLifecycle = lifecycle;
    renderSchedule();
    expect(useDragCpmMock.mock.lastCall?.[0].externalLinks).toBe(expected);
    expect(useKeyboardRescheduleMock.mock.lastCall?.[0].externalLinks).toBe(expected);
  });
});

describe('exact date entry during a keyboard reschedule', () => {
  it('saves the typed date through the commit that previews it first', () => {
    renderSchedule();
    const target = mockTasks!.find((t) => !t.isSummary)!;
    act(() => useKeyboardRescheduleMock.mock.lastCall![0].onOpenDatePopover(target.id));
    expect(datePopoverMock.taskId).toBe(target.id);
    act(() => datePopoverMock.confirm!('2027-03-01'));
    expect(commitRescheduleMock).toHaveBeenCalledExactlyOnceWith(target.id, '2027-03-01');
    expect(datePopoverMock.taskId).toBeNull();
  });
});

// #2892 — `SeedBanner` and the schedule's own ⌘Z are both live on a fresh apply.
describe('ScheduleView — ⌘Z reverses one act, not also the template apply', () => {
  const pressUndo = () => fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });

  beforeEach(() => {
    mockRole = ROLE_ADMIN;
    mockApplicationStatus = 'success';
  });

  it('leaves the template apply alone while a paste can be undone', async () => {
    const undo = vi.fn();
    mockPasteMany = {
      undo,
      receipt: {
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
        columns: [],
        operationId: 'op-1',
        canUndo: true,
      },
    };
    renderSchedule(['/?templateApplication=app-1']);
    await act(async () => {});
    pressUndo();
    act(() => capturedKeyBindings['mod+z']?.(new KeyboardEvent('keydown', { key: 'z' })));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(undoTemplateApplyMock).not.toHaveBeenCalled();
  });

  // Both listeners a real ⌘Z reaches: the banner's (keydown) and the Schedule's binding.
  const pressUndoEverywhere = () => {
    pressUndo();
    act(() => capturedKeyBindings['mod+z']?.(new KeyboardEvent('keydown', { key: 'z' })));
  };
  const trail = (projectId: string, entry: { operationId?: string; blocksUndo?: boolean }) =>
    useTrailStore.setState({
      projectId,
      entries: [{ id: 1, text: 'An act.', at: new Date(), ...entry }],
    });

  it('leaves it alone while an outline act can be undone', async () => {
    trail('project-1', { operationId: 'op-2' });
    renderSchedule(['/?templateApplication=app-1']);
    await act(async () => {});
    pressUndoEverywhere();
    expect(undoStructuralMock).toHaveBeenCalledTimes(1);
    expect(undoTemplateApplyMock).not.toHaveBeenCalled();
  });

  it('refuses to undo an outline act while offline (#5618)', async () => {
    trail('project-1', { operationId: 'op-2' });
    renderSchedule(['/?templateApplication=app-1']);
    await act(async () => {});
    await pressOffline(pressUndoEverywhere);
    expect(undoStructuralMock).not.toHaveBeenCalled();
  });

  it('ignores an act recorded on another project', async () => {
    trail('other', { operationId: 'op-2' });
    renderSchedule(['/?templateApplication=app-1']);
    await act(async () => {});
    pressUndoEverywhere();
    expect(undoStructuralMock).not.toHaveBeenCalled();
    expect(undoTemplateApplyMock).toHaveBeenCalledTimes(1);
  });

  it('does not reverse the template apply past a newer act it cannot undo', async () => {
    trail('project-1', {});
    renderSchedule(['/?templateApplication=app-1']);
    await act(async () => {});
    pressUndoEverywhere();
    expect(undoStructuralMock).not.toHaveBeenCalled();
    expect(undoTemplateApplyMock).not.toHaveBeenCalled();
  });

  it('steps over an act that sits beside the undo stack', async () => {
    trail('project-1', { blocksUndo: false });
    renderSchedule(['/?templateApplication=app-1']);
    await act(async () => {});
    pressUndoEverywhere();
    expect(undoTemplateApplyMock).toHaveBeenCalledTimes(1);
  });

  it('leaves it alone after a delete the trail has no entry for', async () => {
    // What the task drawer's Delete leaves behind: a session entry and nothing else.
    const receipt = makeReceipt([{ name: 'Lift' }]);
    useDeleteSession.setState({ deletes: [{ projectId: 'project-1', receipt }] });
    onTestFinished(() => useDeleteSession.setState({ deletes: [] }));
    renderSchedule(['/?templateApplication=app-1']);
    await act(async () => {});
    pressUndoEverywhere();
    expect(undoTemplateApplyMock).not.toHaveBeenCalled();
  });

  it('gives ⌘Z to the banner when nothing newer can be undone', async () => {
    renderSchedule(['/?templateApplication=app-1']);
    await act(async () => {});
    pressUndo();
    expect(undoTemplateApplyMock).toHaveBeenCalledTimes(1);
  });
});

describe('ScheduleView — plan state in the context bar (#3260)', () => {
  afterEach(() => {
    mockLifecycle = undefined;
    mockRole = ROLE_MEMBER;
  });

  it('states Draft, and the mode reads Author', () => {
    mockLifecycle = 'draft';
    renderSchedule();
    expect(screen.getByTestId('schedule-plan-state')).toHaveTextContent('State · Draft');
    expect(screen.getByTestId('schedule-mode-chip')).toHaveTextContent(/^Author/);
  });

  it('states health vs the baseline once committed, and the mode reads Amend', () => {
    mockLifecycle = 'active';
    mockBaselines = [{ id: 'b1', name: 'Baseline v1', is_active: true }];
    window.localStorage.setItem('trueppm.schedule.authorMode.test-user-1.project-1', 'author');
    renderSchedule();
    expect(screen.getByTestId('schedule-plan-state')).toHaveTextContent(
      'Health · On track vs Baseline v1',
    );
    expect(screen.getByTestId('schedule-mode-chip')).toHaveAccessibleName(/Amend/);
  });

  it('states it in the shell v2 toolbar too', () => {
    mockLifecycle = 'draft';
    setFeatureFlag('shell_v2', true);
    onTestFinished(() => act(() => setFeatureFlag('shell_v2', false)));
    renderSchedule();
    expect(screen.getByTestId('schedule-toolbar-v2')).toContainElement(
      screen.getByTestId('schedule-plan-state'),
    );
  });

  it('has no readout for a viewer', () => {
    mockLifecycle = 'draft';
    mockRole = ROLE_VIEWER;
    renderSchedule();
    expect(screen.queryByTestId('schedule-plan-state')).not.toBeInTheDocument();
  });
});

describe('ScheduleView — gates while links or full rows are not loaded (#3382)', () => {
  const chord = () => ({ preventDefault: vi.fn() }) as unknown as KeyboardEvent;
  const toast = () => useScheduleStore.getState().scheduleActionToast?.message;

  it('refuses group, ungroup and classify on slim rows, and says why', () => {
    mockIsSlim = true;
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t1'));
    for (const gesture of [
      () => capturedKeyBindings['mod+alt+g']?.(chord()),
      () => capturedKeyBindings['mod+shift+alt+g']?.(chord()),
      () => panelProps.onClassifyRequest?.('t2'),
    ]) {
      act(() => useScheduleStore.setState({ scheduleActionToast: null }));
      act(() => void gesture());
      expect(toast()).toBe(TASKS_LOADING_REFUSAL);
    }
    expect(groupTasksMutate).not.toHaveBeenCalled();
    expect(ungroupTasksMutate).not.toHaveBeenCalled();
  });

  it.each([true, false])('opens bulk edit only off slim rows (slim %s)', (slim) => {
    mockIsSlim = slim;
    renderSchedule();
    act(() => capturedBuildMode!.focus.focusRow('t2'));
    act(() => capturedBuildMode!.focus.selectIds(['t2', 't3']));
    act(() => void capturedKeyBindings['mod+shift+k']?.(chord()));
    expect(screen.queryAllByRole('dialog', { name: /Edit/ }).length > 0).toBe(!slim);
  });

  it('refuses add-dependency while the links load, naming why', () => {
    mockLinksStatus = 'loading';
    renderSchedule();
    act(() => panelProps.onAddDependencyRequest?.('t2'));
    expect(toast()).toBe(linksRefusal('loading'));
  });

  it.each([undefined, 'loading'] as const)('gates the link-derived surfaces (%s)', (status) => {
    mockRole = ROLE_SCHEDULER;
    mockLinksStatus = status;
    renderSchedule();
    const ready = status === undefined;
    expect(fakeEngine.setLinkAuthoring).toHaveBeenLastCalledWith(ready);
    act(() => panelProps.onHoverChange?.('t2'));
    expect(hoverOriginMock).toHaveBeenLastCalledWith(ready ? 't2' : null);
    expect(exportArgs.blocked?.short).toBe(ready ? undefined : 'dependencies loading');
    expect(useDragCpmMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ linksUnknown: !ready }),
    );
    expect(useKeyboardRescheduleMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ linksUnknown: !ready }),
    );
  });

  it.each([undefined, 'loading'] as const)(
    'shows the Next strip only with links (%s)',
    (status) => {
      mockRole = ROLE_VIEWER; // no coach bar competes for the bottom band
      mockLinksStatus = status;
      renderSchedule();
      expect(screen.queryByTestId('next-strip') !== null).toBe(status === undefined);
    },
  );

  it.each([undefined, 'loading'] as const)('focus mode dims only a known chain (%s)', (status) => {
    mockLinksStatus = status;
    useScheduleStore.setState({ selectedTaskId: 't2' });
    renderSchedule(['/?focus=1']);
    expect(panelProps.focusChainIds !== undefined).toBe(status === undefined);
  });

  it.each([true, false])('moves no bar while the rows are slim (slim %s)', (slim) => {
    mockIsSlim = slim;
    renderSchedule();
    expect(fakeEngine.setBarEditing).toHaveBeenLastCalledWith(!slim);
    expect(useKeyboardRescheduleMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ tasksSlim: slim }),
    );
    expect(exportArgs.blocked?.short).toBe(slim ? 'task details loading' : undefined);
  });

  it('answers the export chord with the reason instead of opening', () => {
    mockLinksStatus = 'error';
    renderSchedule();
    fireEvent.keyDown(window, { key: 'e', metaKey: true, shiftKey: true });
    expect(toast()).toBe(linksRefusal('error'));
  });
});

describe.each([false, true])('ScheduleView \u2014 fold all (#5658), shell v2 %s', (v2) => {
  const row = (id: string, wbs: string, over: Partial<Task> = {}): Task => ({
    ...FIXTURE_TASKS.find((t) => t.id === 't2')!,
    id,
    name: id,
    wbs,
    parentId: null,
    ...over,
  });
  const kids = Array.from({ length: 12 }, (_, i) =>
    row(`k${i + 1}`, `1.${i + 2}`, { parentId: 'phase' }),
  );
  const occurrences = Array.from({ length: 3 }, (_, i) =>
    row(`o${i + 1}`, `${i + 3}`, { recurrenceTemplateId: 'standup' }),
  );
  const all = [
    row('phase', '1', { isSummary: true }),
    row('sub', '1.1', { isSummary: true, parentId: 'phase' }),
    row('deep', '1.1.1', { parentId: 'sub' }),
    ...kids,
    row('standup', '2'),
    ...occurrences,
  ];
  const listed = () => panelRenders[panelRenders.length - 1];
  const control = () =>
    (
      panelProps as unknown as {
        foldAll?: { allOpen: boolean; disabled: boolean; onToggle: () => void };
      }
    ).foldAll;

  beforeEach(() => {
    act(() => setFeatureFlag('shell_v2', v2));
    mockTasks = all;
    mockLinks = [];
  });
  afterEach(() => {
    act(() => setFeatureFlag('shell_v2', false));
  });

  it('opens every row, then folds every level and restores the cap', async () => {
    renderSchedule();
    await screen.findByText('standup');
    act(() => useWbsStore.getState().toggle('sub'));
    act(() => useWbsStore.getState().expand([]));
    if (control()!.allOpen) act(() => control()!.onToggle());
    expect(control()!.allOpen).toBe(false);

    act(() => control()!.onToggle());
    expect([...listed()].sort()).toEqual(all.map((t) => t.id).sort());
    expect(control()!.allOpen).toBe(true);
    expect(screen.getByText('All items expanded.')).toBeInTheDocument();

    act(() => control()!.onToggle());
    expect(listed()).toEqual(['phase', 'standup']);
    expect(screen.getByText('All items collapsed.')).toBeInTheDocument();
    // Non-summary ids stay, so a row gaining its first child shows it.
    expect(useWbsStore.getState().expandedIds.has('standup')).toBe(true);
    expect(useWbsStore.getState().expandedIds.has('phase')).toBe(false);
    expect(useWbsStore.getState().expandedIds.has('sub')).toBe(false);

    // Reopening the phase shows the capped list again (v2 only has a cap).
    act(() => useWbsStore.getState().toggle('phase'));
    const children = listed().filter((id) => id === 'sub' || id.startsWith('k'));
    expect(children).toHaveLength(v2 ? 10 : 13);
  });

  it('offers no control on a plan with no summaries', async () => {
    mockTasks = [row('standup', '1')];
    renderSchedule();
    await screen.findByText('standup');
    expect(control()).toBeUndefined();
  });
});
